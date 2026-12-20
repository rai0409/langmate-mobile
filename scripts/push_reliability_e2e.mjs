import { seedCurrentConsent } from './consent_fixture.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { localRuntime } = require('./lib/config/isolation');
const { processOutboxById, processReceipts, processDuePush } = require('./lib/pushProcessor');
const { applyRegistration } = require('./lib/push/registration');
const { FakePushProvider } = require('./lib/push/fakeProvider');
const { normalizeReceipt, ExpoPushProvider } = require('./lib/push/expoProvider');
assert.ok(localRuntime());
initializeApp({ projectId: 'demo-langmate' });
const db = getFirestore();
await seedCurrentConsent(db, 's', 'r', 'u', 'other', 'x');
const queue = db.collection('notificationOutbox');
const epoch = Timestamp.fromMillis(0);
const fake = new FakePushProvider('success');
const match = db.doc('matches/m');
await match.set({ memberUids: ['s', 'r'] });
const token = (id) => db.doc('users/r/pushTokens/' + id);
async function devices() {
  for (const id of ['a', 'b'])
    await token(id).set({ enabled: true, token: 'ExpoPushToken[fixture-' + id + ']' });
}
await devices();
async function row(id, extra = {}) {
  const key = 'message_received:m:' + id + ':r';
  const ref = queue.doc(key);
  await match.collection('messages').doc(id).set({ fromUid: 's' });
  await ref.set({
    status: 'pending',
    type: 'message_received',
    idempotencyKey: key,
    matchId: 'm',
    messageId: id,
    senderUid: 's',
    recipientUid: 'r',
    nextAttemptAt: epoch,
    ...extra,
  });
  return ref;
}
async function test(id, expected, body) {
  console.log('START', id, expected);
  const start = Date.now();
  await body();
  console.log('PASS', id, 'elapsedMs', Date.now() - start, 'exit=0');
}
const state = async (ref) => (await ref.get()).data();
const send = (ref, p = fake, hook) => processOutboxById(db, ref.id, p, hook);
await test(
  'legacy retry',
  'unmapped prior device outcomes suppress all automatic sends',
  async () => {
    const old = await row('legacy-retry', {
      status: 'retryable_failed',
      retryCount: 1,
      providerResponse: [{ ok: false }],
    });
    let calls = 0;
    await send(old, {
      name: 'fake',
      sendPushBatch: async () => {
        calls++;
        return [];
      },
    });
    assert.equal(calls, 0);
    assert.equal((await state(old)).status, 'delivery_unknown');
  },
);
await test(
  'T01/T02',
  'same source snapshot across concurrent and repeated events creates one outbox and one unread increment',
  async () => {
    const msg = match.collection('messages').doc('duplicate');
    await msg.set({ fromUid: 's', sentAt: Timestamp.now() });
    const event = { params: { matchId: 'm', messageId: 'duplicate' }, data: await msg.get() };
    const { incrementUnreadForMessage } = require('./lib/unread');
    await Promise.all([incrementUnreadForMessage.run(event), incrementUnreadForMessage.run(event)]);
    await incrementUnreadForMessage.run(event);
    assert.equal((await queue.where('messageId', '==', 'duplicate').get()).size, 1);
    assert.equal((await match.collection('memberStates').doc('r').get()).get('unreadCount'), 1);
    await send(queue.doc('message_received:m:duplicate:r'));
  },
);
await test(
  'T03',
  'tampered sender, recipient, match, message and type all suppress send',
  async () => {
    for (const [key, value] of Object.entries({
      type: 'bogus',
      senderUid: 'x',
      recipientUid: 'x',
      matchId: 'x',
      messageId: 'x',
    })) {
      const ref = await row('invalid-' + key, { [key]: value });
      await send(ref);
      assert.ok(['permanently_failed', 'skipped'].includes((await state(ref)).status));
    }
  },
);
for (const mode of ['retryable', 'invalid', 'unknown']) {
  await test(
    { retryable: 'T05/T06/T15/T16', invalid: 'T07', unknown: 'T08/T19' }[mode],
    'only explicitly rejected device may retry',
    async () => {
      await devices();
      const ref = await row('mixed-' + mode);
      const calls = [];
      const provider = {
        name: 'fake',
        sendPushBatch: async (targets, payload) => {
          calls.push(targets.map((t) => t.tokenId));
          const a = targets.filter((t) => t.tokenId === 'a'),
            b = targets.filter((t) => t.tokenId === 'b');
          return [
            ...(await fake.sendPushBatch(a, payload)),
            ...(mode === 'unknown'
              ? []
              : await new FakePushProvider(mode).sendPushBatch(b, payload)),
          ];
        },
      };
      await send(ref, provider);
      const first = await state(ref);
      assert.equal(first.devices.length, 2);
      assert.equal(first.devices.find((d) => d.tokenId === 'a').state, 'accepted');
      await send(ref, provider);
      assert.equal(calls.length, 1);
      if (mode === 'retryable') {
        assert.ok(first.nextAttemptAt.toMillis() > Date.now());
        await ref.update({ nextAttemptAt: epoch });
        await send(ref, {
          name: 'fake',
          sendPushBatch: async (t, p) => {
            calls.push(t.map((d) => d.tokenId));
            return fake.sendPushBatch(t, p);
          },
        });
        assert.deepEqual(calls[1], ['b']);
        assert.equal((await state(ref)).ticketIds.length, 2);
      } else
        assert.equal(
          first.devices.find((d) => d.tokenId === 'b').state,
          mode === 'unknown' ? 'delivery_unknown' : 'permanently_failed',
        );
    },
  );
}
await devices();
await test('T09/T10', 'two workers recover expired claim with one provider call', async () => {
  const ref = await row('claimed', {
    status: 'processing',
    deliveryPhase: 'claimed',
    leaseExpiresAt: epoch,
  });
  let calls = 0;
  const p = {
    name: 'fake',
    sendPushBatch: async (t, p) => {
      calls++;
      return fake.sendPushBatch(t, p);
    },
  };
  await Promise.all([send(ref, p), send(ref, p)]);
  assert.equal(calls, 1);
});
await test(
  'T11/T12/T13/T14',
  'uncertain durable reservation suppresses retries and stale results',
  async () => {
    for (const phase of ['dispatching', null]) {
      const ref = await row('expired-' + phase, {
        status: 'processing',
        deliveryPhase: phase,
        leaseExpiresAt: epoch,
      });
      await send(ref);
      assert.equal((await state(ref)).status, 'delivery_unknown');
    }
    const ref = await row('lost');
    let sends = 0;
    await send(ref, {
      name: 'fake',
      sendPushBatch: async (t, p) => {
        sends++;
        const result = await fake.sendPushBatch(t, p);
        await ref.update({ leaseExpiresAt: epoch });
        return result;
      },
    });
    assert.equal((await state(ref)).deliveryPhase, 'dispatching');
    await send(ref);
    await send(ref);
    assert.equal((await state(ref)).status, 'delivery_unknown');
    assert.equal(sends, 1);
  },
);
await test('T17/T18', 'exhausted never calls, disconnected stays unknown', async () => {
  let calls = 0;
  const p = {
    name: 'fake',
    sendPushBatch: async () => {
      calls++;
      throw Error('fixture');
    },
  };
  await send(await row('limit', { retryCount: 5 }), p);
  assert.equal(calls, 0);
  const ref = await row('disconnect');
  await send(ref, p);
  await send(ref, p);
  assert.equal((await state(ref)).status, 'delivery_unknown');
  assert.equal(calls, 1);
});
await test(
  'T21/T22/T23/T24/T25/T26/T27',
  'partial receipts, stale registration, due retries and exhaustion',
  async () => {
    // Isolate this receipt queue from tickets created by earlier cases.
    await processReceipts(db, fake);
    const ref = await row('receipts');
    await send(ref);
    await token('a').update({ token: 'ExpoPushToken[updated]' });
    let calls = 0;
    const p = {
      name: 'fake',
      getReceipts: async (ids) => {
        calls++;
        return ids.map((id) =>
          normalizeReceipt(
            id,
            id.endsWith('a')
              ? { status: 'error', details: { error: 'DeviceNotRegistered' } }
              : undefined,
          ),
        );
      },
    };
    await Promise.all([processReceipts(db, p), processReceipts(db, p)]);
    assert.equal(calls, 1);
    assert.equal((await state(ref)).receiptStatus, 'retryable_failed');
    assert.equal((await state(token('a'))).enabled, true);
    await ref.update({ nextReceiptAttemptAt: epoch });
    await processReceipts(db, {
      name: 'fake',
      getReceipts: async (ids) => {
        assert.deepEqual(ids, ['fake-ticket-b']);
        return new FakePushProvider('receipt-invalid').getReceipts(ids);
      },
    });
    assert.equal((await state(token('b'))).enabled, false);
    assert.equal(Object.keys((await state(ref)).receiptResults).length, 2);
    const exhausted = await row('receipt-exhausted');
    await send(exhausted);
    await exhausted.update({ receiptCheckCount: 4 });
    await processReceipts(db, { name: 'fake', getReceipts: async () => [] });
    assert.equal((await state(exhausted)).receiptStatus, 'exhausted');
    await send(exhausted);
    assert.equal((await state(exhausted)).status, 'sent');
  },
);
await test(
  'T28/T29/T30/T35',
  'ownership conflict, revocation sequence, deletion deny',
  async () => {
    const registration = {
      secret: randomBytes(32).toString('hex'),
      uid: 'u',
      action: 'register',
      token: 'ExpoPushToken[unique]',
      platform: 'ios',
      sequence: 1,
    };
    const competing = { ...registration, uid: 'other', secret: randomBytes(32).toString('hex') };
    await assert.rejects(applyRegistration(db, 'x', registration));
    const races = await Promise.allSettled([
      applyRegistration(db, 'u', registration),
      applyRegistration(db, 'other', competing),
    ]);
    assert.equal(races.filter((r) => r.status === 'fulfilled').length, 1);
    const winner = races[0].status === 'fulfilled' ? registration : competing;
    await applyRegistration(db, winner.uid, { ...winner, action: 'disable', sequence: 2 });
    assert.equal((await applyRegistration(db, winner.uid, winner)).status, 'superseded');
    await db.doc('accountDeletionRequests/' + winner.uid).set({ status: 'processing' });
    await assert.rejects(applyRegistration(db, winner.uid, { ...winner, sequence: 3 }));
  },
);
await test(
  'T31/T32/T33/T34',
  'block and deletion race at reservation and after handoff',
  async () => {
    for (const [id, path, point] of [
      ['before', 'blocks/r_s', 0],
      ['reserved', 'blocks/s_r', 1],
      ['deletion', 'accountDeletionRequests/r', 1],
      ['inflight', 'blocks/s_r', 2],
    ]) {
      const ref = await row(id);
      let calls = 0;
      const gate = db.doc(path);
      const set = () => gate.set({ status: 'processing' });
      if (point === 0) await set();
      await send(
        ref,
        {
          name: 'fake',
          sendPushBatch: async (t, p) => {
            calls++;
            if (point === 2) await set();
            return fake.sendPushBatch(t, p);
          },
        },
        point === 1 ? set : undefined,
      );
      assert.equal(calls, point === 2 ? 1 : 0);
      assert.equal((await state(ref)).status, point === 2 ? 'delivery_unknown' : 'skipped');
      await gate.delete();
    }
  },
);
await test('T20', 'credential rejection terminal using injected HTTP', async () => {
  const p = new ExpoPushProvider(
    'fixture',
    async () =>
      new Response(
        JSON.stringify({ data: [{ status: 'error', details: { error: 'InvalidCredentials' } }] }),
      ),
  );
  const [r] = await p.sendPushBatch([{ token: 'fixture', tokenId: 'test' }], {
    title: 'fixed',
    body: 'fixed',
    data: {},
  });
  assert.equal(r.retryable, false);
  assert.equal(r.permanent, true);
});
// This suite owns its ephemeral emulator. Limit cleanup to the outbox rows it seeded.
for (const doc of (await queue.limit(80).get()).docs) await doc.ref.delete();
const { Transaction, Query, WriteBatch } = require('firebase-admin/firestore');
let metrics;
function measure(proto, key, wrap) {
  const original = proto[key];
  proto[key] = function (...args) {
    return wrap(original.bind(this), args);
  };
}
for (const [proto, key] of [
  [Transaction.prototype, 'get'],
  [Transaction.prototype, 'getAll'],
  [Query.prototype, 'get'],
]) {
  measure(proto, key, async (run, args) => {
    const result = await run(...args);
    if (metrics) {
      if (Array.isArray(result)) metrics.reads += result.length;
      else if (typeof result.size === 'number') {
        metrics.reads += result.size;
        metrics.pages++;
      } else metrics.reads++;
    }
    return result;
  });
}
for (const key of ['set', 'update', 'delete', 'create'])
  measure(WriteBatch.prototype, key, (run, args) => {
    if (metrics) metrics.writeOperations++;
    return run(...args);
  });
await devices();
for (const size of [0, 1, 100, 101, 1000]) {
  await test(
    'T39/' + size,
    'finite scheduler scans with due rows behind future records',
    async () => {
      const stale =
        size >= 100
          ? await row('stale-' + size, {
              status: 'processing',
              deliveryPhase: 'dispatching',
              leaseExpiresAt: epoch,
            })
          : null;
      const due = size ? await row('tail-' + size) : null;
      const invalid = size >= 100 ? queue.doc('000-invalid-' + size) : null;
      if (invalid) await invalid.set({ status: 'pending', nextAttemptAt: epoch });
      const future = size - (due ? 1 : 0) - (stale ? 1 : 0) - (invalid ? 1 : 0);
      const futures = [];
      for (let i = 0; i < future;) {
        const batch = db.batch();
        const end = Math.min(i + 250, future);
        for (; i < end; i++) {
          const ref = queue.doc('future-' + size + '-' + i);
          futures.push(ref);
          batch.set(ref, {
            status: 'retryable_failed',
            nextAttemptAt: Timestamp.fromMillis(Date.now() + 3600000),
          });
        }
        await batch.commit();
      }
      metrics = {
        size,
        reads: 0,
        writeOperations: 0,
        pages: 0,
        providerCalls: 0,
        duplicateSends: 0,
        maxConcurrentProvider: 0,
      };
      let concurrent = 0;
      const seen = new Set();
      const start = Date.now();
      const provider = {
        name: 'fake',
        sendPushBatch: async (ts, p) => {
          metrics.providerCalls++;
          metrics.maxConcurrentProvider = Math.max(metrics.maxConcurrentProvider, ++concurrent);
          for (const t of ts) {
            if (seen.has(t.tokenId)) metrics.duplicateSends++;
            seen.add(t.tokenId);
          }
          try {
            return await fake.sendPushBatch(ts, p);
          } finally {
            concurrent--;
          }
        },
        getReceipts: (ids) => fake.getReceipts(ids),
      };
      await processDuePush(db, provider);
      await processDuePush(db, provider);
      const result = {
        ...metrics,
        elapsedMs: Date.now() - start,
        future,
        quarantined: stale ? 2 : 0,
      };
      metrics = null;
      console.log('PERFORMANCE', JSON.stringify(result));
      assert.equal(result.duplicateSends, 0);
      assert.equal(result.providerCalls, due ? 1 : 0);
      if (due) assert.equal((await state(due)).status, 'sent');
      if (stale) assert.equal((await state(stale)).status, 'delivery_unknown');
      if (invalid) assert.equal((await state(invalid)).status, 'permanently_failed');
      const refs = [...futures, stale, due, invalid].filter(Boolean);
      while (refs.length) {
        const batch = db.batch();
        for (const ref of refs.splice(0, 250)) batch.delete(ref);
        await batch.commit();
      }
    },
  );
}
await db.terminate();
