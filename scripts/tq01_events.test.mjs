import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
const load = createRequire(new URL('../functions/package.json', import.meta.url));
assert.equal(load('./lib/config/isolation').localRuntime(), true);
assert.equal(process.env.PUSH_PROVIDER, 'fake');
const { initializeApp, deleteApp } = load('firebase-admin/app');
const { Timestamp, getFirestore } = load('firebase-admin/firestore');
const { createMatchForMutualConnect } = load('./lib/matchCreation');
const { incrementUnreadForMessage } = load('./lib/unread');
const { changeRequest } = load('./lib/accountDeletionLifecycle');
const { interruptedDelivery } = load('./lib/notificationOutbox');

test('GOLD-01 duplicate events preserve match and unread, cancellation preserves generation', async (t) => {
  const app = initializeApp({ projectId: 'demo-langmate' });
  const db = getFirestore(app);
  t.after(async () => {
    await db.terminate();
    await deleteApp(app);
  });
  const a = 'gA',
    b = 'gB',
    matchId = 'gA_gB',
    messageId = 'm0';
  const match = db.doc('matches/' + matchId);
  const flag = match.collection('memberStates').doc(b);
  const request = db.doc('accountDeletionRequests/' + b);
  const now = 1800000000000;
  const stamp = Timestamp.fromMillis(now);
  const batch = db.batch();
  for (const [uid, peer] of [
    [a, b],
    [b, a],
  ]) {
    batch.create(db.doc('policyReceipts/' + uid + '/versions/ja-2026-12-14-draft1'), {
      uid,
      adult: true,
      status: 'draft',
      acceptedAt: Timestamp.fromMillis(1797000000000),
      version: 'ja-2026-12-14-draft1',
      hash: '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c',
    });
    batch.create(db.doc('swipes/' + uid + '_' + peer), {
      fromUid: uid,
      toUid: peer,
      action: 'connect',
    });
  }
  await batch.commit();
  assert.equal((await match.get()).exists, false);
  const swipes = await db.getAll(db.doc('swipes/gB_gA'), db.doc('swipes/gA_gB'));
  const deliver = (s) =>
    createMatchForMutualConnect.run({ params: { swipeId: s.id }, data: { after: s } });
  await Promise.all(swipes.map(deliver));
  const first = await match.get();
  assert.deepEqual(first.get('memberUids'), [a, b]);
  assert.equal(first.get('matchId'), matchId);
  assert.ok(first.get('createdAt') instanceof Timestamp);
  await deliver(swipes[0]);
  assert.ok(first.updateTime.isEqual((await match.get()).updateTime));
  assert.equal((await db.collection('matches').get()).size, 1);
  const out = db.collection('notificationOutbox');
  assert.equal((await out.get()).size, 0);
  const msg = match.collection('messages').doc(messageId);
  await msg.create({ fromUid: a, sentAt: stamp, text: '合成' });
  const event = { params: { matchId, messageId }, data: await msg.get() };
  const replay = () => incrementUnreadForMessage.run(event);
  await Promise.all([replay(), replay()]);
  const [state, initial] = await db.getAll(
    flag,
    db.doc('notificationOutbox/message_received:gA_gB:m0:gB'),
  );
  assert.equal(state.get('unreadCount'), 1);
  assert.equal(initial.get('recipientUid'), b);
  assert.equal(initial.get('senderUid'), a);
  assert.equal(initial.get('status'), 'pending');
  assert.equal(initial.get('deliveryProvider'), 'not_configured');
  await replay();
  assert.equal((await out.get()).size, 1);
  assert.ok(initial.updateTime.isEqual((await initial.ref.get()).updateTime));
  assert.ok(state.updateTime.isEqual((await flag.get()).updateTime));
  assert.equal((await flag.parent.get()).size, 1);
  const token = { auth_time: now / 1000 };
  await changeRequest(db, b, false, null, token, () => now);
  const start = await request.get();
  const gen = start.get('requestGeneration');
  assert.match(gen, /^v2:[a-f0-9-]{36}$/);
  assert.equal(start.get('status'), 'scheduled');
  assert.equal(start.get('scheduledFor').toMillis(), now + 604800000);
  await changeRequest(db, b, true, gen, token, () => now + 1);
  const end = await request.get();
  assert.equal(end.get('status'), 'cancelled');
  assert.equal(end.get('requestGeneration'), gen);
  assert.equal(end.get('cancelledAt').toMillis(), now + 1);
  const outcome = interruptedDelivery('processing', undefined);
  assert.deepEqual(outcome, {
    status: 'delivery_unknown',
    terminalReason: 'provider_acceptance_unknown',
    leaseExpiresAt: null,
  });
  console.log(
    'GOLDEN',
    JSON.stringify([
      first.get('matchId'),
      first.get('memberUids'),
      initial.id,
      initial.get('status'),
      state.get('unreadCount'),
      start.get('status'),
      start.get('scheduledFor').toMillis(),
      end.get('status'),
      end.get('cancelledAt').toMillis(),
      outcome,
    ]),
  );
});
