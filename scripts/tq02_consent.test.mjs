import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { after } from 'node:test';

const load = createRequire(new URL('../functions/package.json', import.meta.url));
assert.equal(load('./lib/config/isolation').localRuntime(), true);
assert.equal(process.env.PUSH_PROVIDER, 'fake');
const { initializeApp, deleteApp } = load('firebase-admin/app');
const { Timestamp, FieldValue, getFirestore } = load('firebase-admin/firestore');
const { safetyOperation } = load('./lib/safety');
const { createMatchForMutualConnect } = load('./lib/matchCreation');
const { incrementUnreadForMessage } = load('./lib/unread');
const { applyRegistration } = load('./lib/push/registration');
const { processOutboxById, processReceipts } = load('./lib/pushProcessor');
const { FakePushProvider } = load('./lib/push/fakeProvider');
const app = initializeApp({ projectId: 'demo-langmate' });
const db = getFirestore(app);
after(async () => {
  await db.terminate();
  await deleteApp(app);
});

const version = 'ja-2026-12-14-draft1';
const receipt = (uid) => db.doc('policyReceipts/' + uid + '/versions/' + version);
const valid = (uid) => ({
  uid,
  version,
  adult: true,
  status: 'draft',
  acceptedAt: FieldValue.serverTimestamp(),
  hash: '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c',
});
const deny = { code: 'permission-denied' };

async function pair(withMatch = true) {
  const [a, b] = [randomUUID(), randomUUID()].sort();
  const matchId = a + '_' + b;
  const match = db.doc('matches/' + matchId);
  const message = { kind: 'message', matchId, messageId: 'm', text: 'synthetic' };
  const batch = db.batch();
  if (withMatch) batch.create(match, { matchId, memberUids: [a, b] });
  for (const uid of [a, b]) batch.create(receipt(uid), valid(uid));
  await batch.commit();
  return { a, b, match, matchId, message };
}

async function effects() {
  const collections = [
    'swipes',
    'matches',
    'messages',
    'notificationOutbox',
    'memberStates',
    'usageLimits',
    'pushTokens',
    'pushTokenOwners',
  ];
  const pages = await Promise.all(collections.map((name) => db.collectionGroup(name).get()));
  return pages.flatMap((page) =>
    page.docs.map((row) => [row.ref.path, row.updateTime, row.data()]),
  );
}

test('CONSENT-03 both parties must qualify before new interactions', async () => {
  const { a, b, message, match } = await pair();
  const connect = { kind: 'swipe', action: 'connect', target: b };
  const skip = { ...connect, action: 'skip' };
  const control = await pair();
  for (const input of [{ ...connect, target: control.b }, control.message]) {
    for (let i = 0; i < 2; i++) assert.equal(await safetyOperation(db, control.a, input), true);
  }
  assert.equal((await db.doc('swipes/' + control.matchId).get()).get('action'), 'connect');
  assert.equal((await control.match.get()).get('lastMessageId'), 'm');
  assert.equal((await control.match.collection('messages').get()).size, 1);
  const limits = await db.collection('usageLimits').where('uid', '==', control.a).get();
  assert.equal(limits.size, 2);
  for (const limit of limits.docs) assert.equal(limit.get('times').length, 1);
  assert.equal(await safetyOperation(db, control.b, { ...skip, target: control.a }), true);
  assert.equal((await db.doc('swipes/' + control.b + '_' + control.a).get()).get('action'), 'skip');
  assert.equal((await db.collection('usageLimits').where('uid', '==', control.b).get()).size, 0);
  const baseline = await effects();
  for (const uid of [a, b]) {
    for (const patch of [
      null,
      { adult: false },
      { adult: 1 },
      { adult: 'true' },
      { uid: 'unrelated' },
      { version: 'old' },
      { hash: 'old' },
      { status: 'revoked' },
      { acceptedAt: Date.now() },
      { acceptedAt: Timestamp.fromMillis(0) },
      { acceptedAt: Timestamp.fromMillis(4102444800000) },
    ]) {
      if (patch) await receipt(uid).set({ ...valid(uid), ...patch });
      else await receipt(uid).delete();
      const label = (uid === a ? 'self' : 'peer') + ' ' + JSON.stringify(patch);
      for (const action of [connect, skip, message])
        await assert.rejects(safetyOperation(db, a, action), deny, label);
      assert.deepEqual(await effects(), baseline, label);
    }
    await receipt(uid).set(valid(uid));
  }
  assert.equal((await match.get()).get('lastMessageId'), undefined);
});

// Inject a retryable gRPC ABORTED at the transaction boundary. The SDK rolls
// back actual staged writes and starts a fresh transaction before the next read.
async function retryLosingConsent(uid, operation) {
  const original = db.runTransaction;
  let attempts = 0;
  db.runTransaction = function (run, options) {
    return original.call(
      this,
      async (tx) => {
        attempts++;
        if (attempts === 2) await receipt(uid).update({ adult: false });
        const result = await run(tx);
        if (attempts === 1) throw Object.assign(new Error('synthetic abort'), { code: 10 });
        return result;
      },
      options,
    );
  };
  try {
    await assert.rejects(operation(), deny);
    assert.equal(attempts, 2);
  } finally {
    delete db.runTransaction;
  }
}

test('CONSENT-04 transaction retries read the current peer receipt', async () => {
  for (let i = 0; i < 3; i++) {
    const { a, b, message } = await pair();
    const baseline = await effects();
    await retryLosingConsent(b, () => safetyOperation(db, a, message));
    assert.deepEqual(await effects(), baseline);
    // Also race an actual concurrent write. Only a send serialized before
    // the withdrawal may commit. The following fresh send must always fail.
    await receipt(b).set(valid(b));
    const [result, changed] = await Promise.all([
      safetyOperation(db, a, message).catch((error) => error.code),
      receipt(b).update({ adult: false }),
    ]);
    const stored = await db.doc('matches/' + message.matchId + '/messages/m').get();
    if (result === true) {
      assert.ok(stored.updateTime.valueOf() <= changed.writeTime.valueOf());
    } else {
      assert.equal(result, 'permission-denied');
      assert.deepEqual(await effects(), baseline);
    }
    const current = await effects();
    await assert.rejects(safetyOperation(db, a, { ...message, messageId: 'after' }), deny);
    assert.deepEqual(await effects(), current);
  }
});

async function eventFor({ a, match, matchId, message }) {
  await safetyOperation(db, a, message);
  const data = await match.collection('messages').doc('m').get();
  const event = { data, params: { matchId, messageId: 'm' } };
  return () => incrementUnreadForMessage.run(event);
}

test('CONSENT-05 delayed match and unread events recheck both parties', async () => {
  for (const role of ['a', 'b']) {
    const p = await pair(false);
    const { a, b, match, matchId } = p;
    for (const [uid, target] of [
      [a, b],
      [b, a],
    ])
      await safetyOperation(db, uid, { kind: 'swipe', action: 'connect', target });
    const afterSwipe = await db.doc('swipes/' + matchId).get();
    const deliver = () =>
      createMatchForMutualConnect.run({
        params: { swipeId: matchId },
        data: { after: afterSwipe },
      });
    const owner = receipt(p[role]);
    await owner.update({ adult: false });
    const beforeMatch = await effects();
    await deliver();
    assert.deepEqual(await effects(), beforeMatch);
    assert.equal((await match.get()).exists, false);
    await owner.set(valid(p[role]));
    await Promise.all([deliver(), deliver()]);
    assert.deepEqual((await match.get()).get('memberUids'), [a, b]);
    const replay = await eventFor(p);
    await owner.delete();
    const baseline = await effects();
    await replay();
    assert.deepEqual(await effects(), baseline);
    await owner.set(valid(p[role]));
    await Promise.all([replay(), replay()]);
    assert.equal((await match.collection('memberStates').doc(b).get()).get('unreadCount'), 1);
    const out = await db.collection('notificationOutbox').where('matchId', '==', matchId).get();
    assert.equal(out.size, 1);
    assert.equal(out.docs[0].get('status'), 'pending');
  }
});

const registration = (uid) => ({
  uid,
  secret: randomBytes(32).toString('hex'),
  sequence: 1,
  token: 'ExpoPushToken[' + randomUUID() + ']',
  platform: 'ios',
  action: 'register',
});
test('CONSENT-06 register uses the writing transaction, disable remains available', async () => {
  const { a } = await pair();
  const input = registration(a);
  const baseline = await effects();
  await retryLosingConsent(a, () => applyRegistration(db, a, input));
  assert.deepEqual(await effects(), baseline);
  await receipt(a).set(valid(a));
  assert.deepEqual(await applyRegistration(db, a, input), { status: 'registered' });
  await receipt(a).delete();
  const before = await effects();
  await assert.rejects(applyRegistration(db, a, { ...input, sequence: 2 }), deny);
  assert.deepEqual(await effects(), before);
  assert.deepEqual(await applyRegistration(db, a, { ...input, sequence: 2, action: 'disable' }), {
    status: 'disabled',
  });
  const tokens = await db.collection('users/' + a + '/pushTokens').get();
  assert.equal(tokens.size, 1);
  assert.equal(tokens.docs[0].get('enabled'), false);
  assert.equal(tokens.docs[0].get('token'), null);
  assert.equal((await db.collection('pushTokenOwners').where('uid', '==', a).get()).size, 0);
});

test('CONSENT-07 dispatch stops before sending and preserves accepted tickets', async () => {
  const fake = new FakePushProvider('success');
  for (const phase of ['before', 'claim', 'flight', 'sent']) {
    for (let i = 0; i < 3; i++) {
      const p = await pair();
      await applyRegistration(db, p.b, registration(p.b));
      const mixed = phase === 'flight' && i === 2;
      if (mixed) await applyRegistration(db, p.b, registration(p.b));
      const tokens = db.collection('users/' + p.b + '/pushTokens');
      const trigger = await eventFor(p);
      await trigger();
      const out = db.doc('notificationOutbox/message_received:' + p.matchId + ':m:' + p.b);
      let sends = 0,
        checks = 0;
      const revoke = () => receipt(i % 2 ? p.a : p.b).delete();
      const provider = {
        name: 'fake',
        async sendPushBatch(...args) {
          sends++;
          const response = await fake.sendPushBatch(...args);
          if (mixed) {
            assert.equal(response.length, 2);
            const invalid = new FakePushProvider('invalid');
            response[1] = (await invalid.sendPushBatch(...args))[1];
          }
          if (phase === 'flight') await revoke();
          return response;
        },
        async getReceipts(...args) {
          checks++;
          return fake.getReceipts(...args);
        },
      };
      if (phase === 'before') await revoke();
      await processOutboxById(db, out.id, provider, phase === 'claim' ? revoke : undefined);
      const first = await out.get();
      const accepted = phase === 'flight' || phase === 'sent';
      assert.equal(first.get('status'), accepted ? 'sent' : 'skipped', phase);
      if (phase === 'sent') await revoke();
      await processOutboxById(db, out.id, provider);
      await processReceipts(db, provider);
      assert.equal(sends, accepted ? 1 : 0);
      assert.equal(checks, 0);
      const final = await out.get();
      if (accepted) {
        assert.equal(first.get('devices')[0].state, 'accepted');
        assert.equal(final.get('status'), 'sent');
        assert.deepEqual(final.get('ticketIds'), [
          'fake-ticket-' + first.get('devices')[0].tokenId,
        ]);
        assert.equal(final.get('receiptStatus'), 'receipt_unknown');
        if (mixed) {
          assert.equal(final.get('deliverySummary'), 'partially_accepted');
          assert.equal(final.get('devices')[1].state, 'permanently_failed');
          assert.equal((await tokens.where('enabled', '==', true).get()).size, 2);
        }
      } else {
        assert.equal(final.get('status'), 'skipped');
        assert.equal(final.get('terminalReason'), 'account_unavailable');
      }
    }
  }
});

test('CONSENT-11 receipts strictly after epoch and no later than readTime', () => {
  const { validReceipt } = load('./lib/policy');
  const epoch = new Timestamp(0, 0);
  const tick = new Timestamp(0, 1000);
  const entry = { ...valid('member'), acceptedAt: tick };
  assert.equal(validReceipt({ ...entry, acceptedAt: epoch }, 'member', tick), false);
  assert.equal(validReceipt(entry, 'member', epoch), false);
  assert.equal(validReceipt(entry, 'member', tick), true);
});

test('DELIVERY-01 missing lease is never a live reservation and is not sent', async () => {
  const provider = new FakePushProvider('success');
  let calls = 0;
  const id = randomUUID();
  const ref = db.doc('notificationOutbox/' + id);
  await ref.create({ recipientUid: randomUUID(), status: 'processing', deliveryPhase: 'claimed' });
  const fake = {
    ...provider,
    name: 'fake',
    async sendPushBatch() {
      calls++;
      return [];
    },
  };
  for (let i = 0; i < 2; i++) await processOutboxById(db, id, fake);
  assert.equal((await ref.get()).get('status'), 'delivery_unknown');
  assert.equal(calls, 0);
});
