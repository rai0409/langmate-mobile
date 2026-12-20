import { seedCurrentConsent } from './consent_fixture.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const r = createRequire(new URL('../functions/package.json', import.meta.url));
const { initializeApp } = r('firebase-admin/app');
const { getFirestore, Timestamp, Query } = r('firebase-admin/firestore');
const { processReceipts, processDuePush } = r('./lib/pushProcessor');
const { FakePushProvider } = r('./lib/push/fakeProvider');
assert.ok(r('./lib/config/isolation').localRuntime());
initializeApp({ projectId: 'demo-langmate' });
const db = getFirestore();
await seedCurrentConsent(db, 'sender', 'r2');
const queue = db.collection('notificationOutbox');
const baseline = process.env.R2_BASELINE === '1';
const past = Timestamp.fromMillis(0);
const future = Timestamp.fromMillis(Date.now() + 3600000);
const groups = {
  pending: 96,
  retry: 96,
  expired: 96,
  future: 200,
  live: 200,
  delivery: 8,
  recover: 8,
  malformed: 1,
  later: 295,
};
const receipt = {
  pending: 'pending',
  retry: 'retryable_failed',
  expired: 'checking',
  future: 'retryable_failed',
  live: 'checking',
};
const key = (id) => 'message_received:r2:' + id + ':r2';
const fake = new FakePushProvider('success');
const checks = new Map();
let active = 0,
  peak = 0,
  sends = 0,
  holdUntil = 0;
const provider = {
  name: 'fake',
  async getReceipts(ids) {
    assert.equal(ids.length, 1);
    const id = ids[0];
    checks.set(id, (checks.get(id) ?? 0) + 1);
    peak = Math.max(peak, ++active);
    try {
      await delay(Math.max(2, holdUntil - Date.now()));
      return await fake.getReceipts(ids);
    } finally {
      active--;
    }
  },
  async sendPushBatch(tokens, payload) {
    sends++;
    return fake.sendPushBatch(tokens, payload);
  },
};
async function fixture() {
  assert.equal((await queue.limit(1).get()).empty, true);
  await db.doc('matches/r2').set({ memberUids: ['sender', 'r2'] });
  const { applyRegistration } = r('./lib/push/registration');
  await applyRegistration(db, 'r2', {
    uid: 'r2',
    secret: 'a'.repeat(64),
    sequence: 1,
    token: 'ExpoPushToken[r2-fixture]',
    platform: 'ios',
    action: 'register',
  });
  for (const [group, count] of Object.entries(groups)) {
    let batch = db.batch();
    for (let i = 0; i < count; i++) {
      const id = group + '-' + String(i).padStart(3, '0');
      const row = {
        idempotencyKey: key(id),
        type: 'message_received',
        matchId: 'r2',
        messageId: id,
        senderUid: 'sender',
        recipientUid: 'r2',
        nextAttemptAt: past,
      };
      if (receipt[group] || group === 'malformed')
        Object.assign(row, {
          status: 'sent',
          receiptStatus: receipt[group] ?? 'pending',
          nextReceiptAttemptAt: group === 'future' ? future : past,
          receiptLeaseUntil: group === 'live' ? future : past,
          receiptAttemptId: 'previous',
          receiptCheckCount: 0,
          ticketIds: group === 'malformed' ? null : ['done', id],
          receiptResults: { done: 'confirmed' },
          devices: [{ state: 'accepted', ticketId: id }, { state: 'delivery_unknown' }],
        });
      else if (group === 'recover')
        Object.assign(row, {
          status: 'processing',
          deliveryPhase: 'claimed',
          leaseExpiresAt: past,
        });
      else
        Object.assign(row, { status: 'pending', nextAttemptAt: group === 'later' ? future : past });
      batch.set(queue.doc(key(id)), row);
      batch.set(db.doc('matches/r2/messages/' + id), { fromUid: 'sender' });
      if (i % 100 === 99) {
        await batch.commit();
        batch = db.batch();
      }
    }
    await batch.commit();
  }
}
async function measure(label, start) {
  const docs = (await queue.get()).docs;
  assert.equal(docs.length, 1000);
  const stats = {};
  for (const [group, total] of Object.entries(groups)) {
    const rows = docs.map((d) => d.data()).filter((x) => x.messageId.startsWith(group + '-'));
    const processed = rows.filter((x) =>
      receipt[group]
        ? x.receiptStatus === 'confirmed'
        : x.status === 'sent' && group !== 'malformed',
    ).length;
    const calls = rows.reduce((n, x) => n + (checks.get(x.messageId) ?? 0), 0);
    stats[group] = { total, processed, remaining: total - processed, calls };
    if (receipt[group]) {
      assert.equal(calls, processed);
      for (const x of rows) {
        assert.equal(x.receiptResults.done, 'confirmed');
        assert.ok(x.devices.some((d) => d.state === 'delivery_unknown'));
        assert.equal(x.receiptCheckCount, x.receiptStatus === 'confirmed' ? 1 : 0);
        assert.equal(x.receiptAttemptId === 'previous', x.receiptCheckCount === 0);
      }
    }
  }
  assert.equal(stats.future.calls + stats.live.calls, 0);
  console.log(label, JSON.stringify({ stats, peak, sends, elapsedMs: Date.now() - start }));
  return stats;
}
try {
  await fixture();
  let last = {};
  for (let round = 1; round <= 3; round++) {
    const start = Date.now(),
      deadline = start + 2000;
    holdUntil = deadline + 100;
    await processReceipts(db, provider, deadline);
    const s = await measure('round-' + round, start);
    for (const group of ['pending', 'retry', 'expired']) {
      if (!baseline || group === 'pending')
        assert.ok(s[group].processed > (last[group]?.processed ?? 0));
      else assert.equal(s[group].processed, 0);
    }
    last = s;
  }
  assert.equal(sends, 0);
  if (!baseline) {
    // Fail only the initial-receipt query. Other SDK queries and transactions use the emulator.
    const limit = Query.prototype.limit;
    let failures = 0;
    Query.prototype.limit = function (n) {
      const q = limit.call(this, n);
      if (n === 48)
        q.get = async () => {
          failures++;
          throw Error('injected receipt query failure');
        };
      return q;
    };
    const start = Date.now();
    try {
      await processReceipts(db, provider, start + 2000);
    } finally {
      Query.prototype.limit = limit;
    }
    const s = await measure('query-fault', start);
    assert.equal(failures, 1);
    assert.equal(s.pending.processed, last.pending.processed);
    assert.ok(
      s.retry.processed > last.retry.processed && s.expired.processed > last.expired.processed,
    );
    for (let i = 1; i <= 2; i++) {
      const start = Date.now();
      await Promise.all([processDuePush(db, provider), processDuePush(db, provider)]);
      await measure('parallel-' + i, start);
    }
    assert.equal(sends, groups.delivery + groups.recover);
    assert.equal(
      (await queue.doc(key('malformed-000')).get()).get('receiptStatus'),
      'receipt_unknown',
    );
    const target = queue.doc(key('pending-000'));
    await target.update({
      receiptStatus: 'pending',
      nextReceiptAttemptAt: Timestamp.fromMillis(-1),
      receiptResults: { done: 'confirmed' },
    });
    let oldGeneration,
      newGeneration,
      takeoverCalls = 0;
    const oldProvider = {
      ...provider,
      async getReceipts(ids) {
        if (!ids.includes('pending-000')) return fake.getReceipts(ids);
        oldGeneration = (await target.get()).get('receiptAttemptId');
        await target.update({ receiptLeaseUntil: Timestamp.fromMillis(-1) });
        const takeover = {
          ...provider,
          async getReceipts(selected) {
            if (selected.includes('pending-000')) takeoverCalls++;
            return fake.getReceipts(selected);
          },
        };
        await Promise.all([processReceipts(db, takeover), processReceipts(db, takeover)]);
        newGeneration = (await target.get()).get('receiptAttemptId');
        return new FakePushProvider('receipt-invalid').getReceipts(ids);
      },
    };
    await processReceipts(db, oldProvider);
    const final = (await target.get()).data();
    assert.ok(oldGeneration && newGeneration && oldGeneration !== newGeneration);
    assert.equal(takeoverCalls, 1);
    assert.equal(final.receiptAttemptId, newGeneration);
    assert.equal(final.receiptResults['pending-000'], 'confirmed');
    assert.equal(final.receiptCheckCount, 3);
    console.log(
      'R2-T06',
      JSON.stringify({ oldGeneration, newGeneration, takeoverCalls, overwrites: 0 }),
    );
  }
} finally {
  await db.terminate();
}
