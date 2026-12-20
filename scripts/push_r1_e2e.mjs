import { seedCurrentConsent } from './consent_fixture.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const r = createRequire(new URL('../functions/package.json', import.meta.url));
const { initializeApp } = r('firebase-admin/app'),
  { getFirestore, Timestamp } = r('firebase-admin/firestore'),
  { applyRegistration } = r('./lib/push/registration'),
  { processOutboxById, processReceipts, processDuePush } = r('./lib/pushProcessor'),
  { FakePushProvider } = r('./lib/push/fakeProvider'),
  { processDeletion } = r('./lib/accountDeletionProcessor'),
  { reconcileDeletion } = r('./lib/accountDeletionFinalization');
assert.ok(r('./lib/config/isolation').localRuntime());
initializeApp({ projectId: 'demo-langmate', storageBucket: 'demo-langmate.appspot.com' });
const db = getFirestore(),
  base = process.env.R1_BASELINE === '1',
  epoch = Timestamp.fromMillis(0),
  fake = new FakePushProvider('success');
await seedCurrentConsent(
  db,
  'sender',
  'generation',
  'mixed-block',
  'mixed-deletion',
  'continuity',
  'three',
  'bulk',
);
const log = (id, data) => console.log(id, JSON.stringify(data));
async function registration(uid, i, seq = 1, token = 'initial', action = 'register', authTime) {
  const secret = createHash('sha256')
      .update(uid + i)
      .digest('hex'),
    deviceId = createHash('sha256').update(secret).digest('hex');
  await applyRegistration(
    db,
    uid,
    {
      uid,
      secret,
      sequence: seq,
      token: 'ExpoPushToken[' + uid + i + token + ']',
      platform: 'ios',
      action,
    },
    authTime,
  );
  return db.doc('users/' + uid + '/pushTokens/' + deviceId);
}
async function row(uid, id) {
  const match = db.doc('matches/' + uid);
  await match.set({ memberUids: ['sender', uid] });
  await match.collection('messages').doc(id).set({ fromUid: 'sender' });
  const key = ['message_received', uid, id, uid].join(':');
  const ref = db.doc('notificationOutbox/' + key);
  await ref.set({
    type: 'message_received',
    matchId: uid,
    senderUid: 'sender',
    recipientUid: uid,
    messageId: id,
    idempotencyKey: key,
    status: 'pending',
    nextAttemptAt: epoch,
  });
  return ref;
}
const due = (ref) => ref.update({ nextAttemptAt: epoch });
const send = (ref, p, hook) => processOutboxById(db, ref.id, p, hook);
(async () => {
  const uid = 'generation',
    device = await registration(uid, 'a'),
    ref = await row(uid, 'one');
  let calls = 0;
  const p = {
    name: 'fake',
    sendPushBatch: async (t, v) => {
      calls++;
      return new FakePushProvider(calls === 1 ? 'retryable' : 'success').sendPushBatch(t, v);
    },
  };
  await send(ref, p);
  const first = (await device.get()).get('generation');
  await registration(uid, 'a', 2);
  const next = (await device.get()).get('generation');
  await device.update({ lastSeenAt: Timestamp.now() });
  await due(ref);
  await send(ref, p);
  log(base ? 'R1-T01' : 'R1-T02/T03/T04', {
    first,
    next,
    calls,
    status: (await ref.get()).get('status'),
  });
  assert.equal(calls, base ? 1 : 2);
  assert.equal(first === next, !base);
  if (!base) {
    await registration(uid, 'a', 3);
    await processReceipts(db, new FakePushProvider('receipt-invalid'));
    assert.equal((await device.get()).get('enabled'), false);
  }
  for (const mode of ['block', 'deletion']) {
    const u = 'mixed-' + mode;
    await registration(u, 'a');
    await registration(u, 'b');
    const f = await row(u, 'two');
    let sends = 0;
    const mixed = {
      name: 'fake',
      sendPushBatch: async (t, v) => {
        sends++;
        return [
          ...(await fake.sendPushBatch(t.slice(0, 1), v)),
          ...(await new FakePushProvider('retryable').sendPushBatch(t.slice(1), v)),
        ];
      },
    };
    await send(f, mixed);
    await due(f);
    const before = (await f.get()).data();
    assert.equal(before.status, 'retryable_failed');
    const req = db.doc('accountDeletionRequests/' + u);
    if (mode === 'block') await db.doc('blocks/sender_' + u).set({ active: true });
    else await req.set({ status: 'processing' });
    await send(f, mixed);
    const stopped = (await f.get()).data();
    log(base ? 'R1-T09' : 'R1-T10/T11', {
      mode,
      sends,
      before: before.devices.map((d) => d.state),
      after: stopped.status,
      devices: stopped.devices.map((d) => d.state),
      parentTickets: stopped.ticketIds?.length ?? 0,
      receipt: stopped.receiptStatus ?? null,
    });
    assert.equal(sends, 1);
    assert.equal(stopped.status, base ? 'skipped' : 'sent');
    if (mode === 'deletion') {
      await req.set({
        uid: u,
        requestId: u,
        requestedBy: u,
        status: 'scheduled',
        scheduledFor: epoch,
      });
      await processDeletion(u, db, { deletePrefix: async () => 0, deleteAuth: async () => {} });
      const finished = await req.get();
      assert.equal(finished.get('status'), 'completed');
      await reconcileDeletion(finished);
      const after = (await f.get()).data(),
        final = (await db.doc('accountDeletionFinalizations/' + u).get()).data();
      log(base ? 'R1-T09-worker' : 'R1-T15/T16', {
        status: after.status,
        devices: !!after.devices,
        tickets: !!after.ticketIds,
        external: after.externalDelivery ?? null,
        observations: final.results ?? final.observations,
        reasons: final.reasons,
        statusFinal: final.status,
      });
      assert.equal(after.devices, undefined);
      assert.equal(after.ticketIds, undefined);
      assert.equal(final.results.recipientUid, base ? 'absent' : 'external_unknown');
      assert.notEqual(final.status, 'verified');
    }
  }
  if (!base) await additional();
  await db.terminate();
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

async function additional() {
  const u = 'continuity',
    d = await registration(u, 'a'),
    ref = await row(u, 'rotate');
  let calls = 0;
  const p = {
    name: 'fake',
    sendPushBatch: async (t, v) => {
      calls++;
      return new FakePushProvider('retryable').sendPushBatch(t, v);
    },
  };
  await send(ref, p);
  await registration(u, 'a', 2, 'changed');
  await due(ref);
  await send(ref, p);
  assert.equal(calls, 1);
  log('R1-T05', { calls });
  const accepted = await row(u, 'receipt');
  await send(accepted, fake);
  const prior = (await d.get()).get('generation');
  await registration(u, 'a', 3, 'changed', 'disable');
  await registration(u, 'a', 4, 'changed');
  await registration(u, 'a', 3, 'changed', 'disable');
  await processReceipts(db, new FakePushProvider('receipt-invalid'));
  assert.notEqual((await d.get()).get('generation'), prior);
  assert.equal((await d.get()).get('enabled'), true);
  await registration(u, 'a', 5, 'changed', 'register', 101);
  const oldSession = (await d.get()).get('generation');
  await registration(u, 'a', 6, 'changed', 'register', 102);
  assert.notEqual((await d.get()).get('generation'), oldSession);
  await registration(u, 'a', 7, 'changed', 'register', 101);
  assert.equal((await d.get()).get('sequence'), 6);
  log('R1-T06/T07', { enabled: true });
  const legacy = await row(u, 'legacy');
  await legacy.update({
    status: 'retryable_failed',
    retryCount: 1,
    devices: [{ tokenId: d.id, state: 'retryable_failed', attempt: 1, attemptId: 'old' }],
  });
  await send(legacy, p);
  assert.equal((await legacy.get()).get('status'), 'delivery_unknown');
  assert.equal(calls, 1);
  log('R1-T08', { calls: 0 });
  const mu = 'three';
  await registration(mu, 'a');
  await registration(mu, 'b');
  for (const mode of ['limit', 'expired', 'exception', 'unknown']) {
    const f = await row(mu, mode);
    const provider = {
      name: 'fake',
      sendPushBatch: async (t, v) => [
        ...(await fake.sendPushBatch(t.slice(0, 1), v)),
        ...(mode === 'unknown'
          ? []
          : await new FakePushProvider('retryable').sendPushBatch(t.slice(1), v)),
      ],
    };
    await send(f, provider);
    if (mode === 'limit') await f.update({ retryCount: 5, nextAttemptAt: epoch });
    if (mode === 'expired') {
      const devices = (await f.get())
        .get('devices')
        .map((d) => (d.state === 'retryable_failed' ? { ...d, state: 'dispatching' } : d));
      await f.update({
        devices,
        status: 'processing',
        deliveryPhase: 'dispatching',
        leaseExpiresAt: epoch,
      });
    }
    if (mode === 'exception') {
      await due(f);
      const { Transaction } = r('firebase-admin/firestore'),
        orig = Transaction.prototype.update;
      let failures = 0;
      Transaction.prototype.update = function (...args) {
        if (args[0].isEqual(f) && args[1]?.status === 'sent' && !failures++) {
          throw Error('synthetic commit failure');
        }
        return orig.apply(this, args);
      };
      try {
        await send(f, fake);
      } finally {
        Transaction.prototype.update = orig;
      }
      assert.ok(failures > 0);
    } else await send(f, p);
    const end = (await f.get()).data();
    assert.equal(end.status, 'sent');
    assert.ok(end.ticketIds.length >= 1);
    if (mode === 'unknown' || mode === 'expired' || mode === 'exception')
      assert.ok(end.devices.some((d) => d.state === 'delivery_unknown'));
    await processReceipts(db, fake);
    if (mode === 'unknown') {
      const result = (await f.get()).data();
      assert.equal(result.receiptStatus, 'confirmed');
      assert.ok(result.devices.some((d) => d.state === 'delivery_unknown'));
      assert.ok(r('./lib/notificationOutbox').externalDeliveryEvidence(result).uncertain);
    }
    log('R1-T12/T13/T14', { mode, status: end.status, devices: end.devices.map((x) => x.state) });
  }
  await fairness();
}
async function fairness() {
  const u = 'bulk',
    d = await registration(u, 'bulk');
  await db.doc('matches/bulk').set({ memberUids: ['sender', u] });
  // Remove only this suite's earlier outbox fixtures in the isolated emulator.
  const previous = await db.collection('notificationOutbox').limit(50).get();
  const clean = db.batch();
  for (const doc of previous.docs) clean.delete(doc.ref);
  await clean.commit();
  let batch = db.batch();
  const future = Timestamp.fromMillis(Date.now() + 3600000);
  for (let i = 0; i < 1000; i++) {
    const id = 'load' + String(i).padStart(4, '0'),
      key = ['message_received', u, id, u].join(':'),
      common = {
        type: 'message_received',
        matchId: u,
        senderUid: 'sender',
        recipientUid: u,
        messageId: id,
        idempotencyKey: key,
        nextAttemptAt: epoch,
      };
    const row =
      i < 96
        ? { status: 'pending' }
        : i < 192
          ? {
              status: 'sent',
              receiptStatus: 'pending',
              nextReceiptAttemptAt: epoch,
              ticketIds: ['receipt-' + i],
              receiptCheckCount: 0,
            }
          : i < 210
            ? { status: 'processing', deliveryPhase: 'claimed', leaseExpiresAt: epoch }
            : i < 219
              ? { status: 'processing', deliveryPhase: 'dispatching', leaseExpiresAt: epoch }
              : i < 222
                ? { status: 'pending', type: 'invalid' }
                : { status: 'retryable_failed', nextAttemptAt: future };
    batch.set(db.doc('notificationOutbox/' + key), { ...common, ...row });
    if (i < 222) batch.set(db.doc('matches/bulk/messages/' + id), { fromUid: 'sender' });
    if ((i + 1) % 125 === 0) {
      await batch.commit();
      batch = db.batch();
    }
  }
  let sends = 0,
    gets = 0,
    live = 0,
    peak = 0;
  const normalStarted = Promise.withResolvers(),
    receiptStarted = Promise.withResolvers(),
    release = Promise.withResolvers();
  const provider = {
    name: 'fake',
    sendPushBatch: async (t, v) => {
      sends++;
      peak = Math.max(peak, ++live);
      normalStarted.resolve();
      await release.promise;
      await new Promise((r) => setTimeout(r, 40));
      live--;
      return fake.sendPushBatch(t, v);
    },
    getReceipts: async (ids) => {
      gets++;
      receiptStarted.resolve();
      await release.promise;
      return fake.getReceipts(ids);
    },
  };
  const started = Date.now();
  const runs = Promise.all([processDuePush(db, provider), processDuePush(db, provider)]);
  let timer;
  try {
    await Promise.race([
      Promise.all([normalStarted.promise, receiptStarted.promise]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('lane starvation')), 15000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    release.resolve();
  }
  await runs;
  const snap = await db.collection('notificationOutbox').get(),
    rows = snap.docs.map((d) => d.data());
  const accepted = rows.filter((x) => x.devices?.some((d) => d.state === 'accepted')).length,
    receipts = rows.filter(
      (x) => x.ticketIds?.[0]?.startsWith('receipt-') && x.receiptStatus === 'confirmed',
    ).length;
  const recovered = rows.filter(
    (x) =>
      x.devices?.some((d) => d.state === 'accepted') &&
      x.messageId >= 'load0192' &&
      x.messageId < 'load0210',
  ).length;
  assert.ok(accepted > recovered && recovered > 0 && receipts > 0);
  assert.equal(sends, accepted);
  assert.equal(
    rows.filter((x) => x.nextAttemptAt?.isEqual(future) && x.status === 'retryable_failed').length,
    778,
  );
  assert.equal(rows.length, 1000);
  log('R1-T17/T18/T19', {
    rows: rows.length,
    accepted,
    recovered,
    receipts,
    sends,
    gets,
    duplicate: sends - accepted,
    concurrentProvider: peak,
    elapsedMs: Date.now() - started,
    deviceEnabled: (await d.get()).get('enabled'),
  });
}
