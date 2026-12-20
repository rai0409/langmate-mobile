import { seedCurrentConsent } from './consent_fixture.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
const r = createRequire(new URL('../functions/package.json', import.meta.url));
assert.ok(r('./lib/config/isolation').localRuntime());
r('firebase-admin/app').initializeApp({ projectId: 'demo-langmate' });
const { getFirestore, Timestamp, Transaction } = r('firebase-admin/firestore');
const db = getFirestore();
await seedCurrentConsent(
  db,
  'subject2',
  'peer',
  ...Array.from({ length: 32 }, (_, i) => 'contact' + (i + 1)),
);
const { safetyOperation, safety, consume, digest } = r('./lib/safety');
const { review, moderate } = r('./lib/moderation');
const { effectiveAction } = r('./lib/moderationPolicy');
const { accountsAvailable } = r('./lib/accountAccess');
const available = (uid) => db.runTransaction((tx) => accountsAvailable(db, tx, uid));
const now = () => Math.floor(Date.now() / 1000);
const call = (uid, data) => safetyOperation(db, uid, data);
const admin = (uid, data, time = now()) =>
  review(db, uid, time, { operationId: randomUUID(), ...data });
const count = async (name) => (await db.collection(name).count().get()).data().count;
const denied = async (p, code = 'permission-denied') => assert.rejects(p, { code });
const report = {
  kind: 'report',
  operationId: 'first',
  target: 'subject',
  reason: 'spam',
  matchId: 'pair',
  messageId: 'real',
};
const profile = (uid) => db.doc('profiles/' + uid).set({ uid, isDiscoverable: true });
const token = await (
  await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }),
  })
).json();
const uid = token.localId;
for (const user of [uid, 'subject', 'rateconnect', 'ratemessage']) {
  const { version, hash } = r('./lib/policy');
  await call(user, { kind: 'acceptPolicy', adult: true, agree: true, version, hash });
}
const request = (data) => ({
  data,
  auth: { uid },
  rawRequest: { get: () => 'Bearer ' + token.idToken },
});
const role = (user, value, active = true) =>
  db.doc('moderationRoles/' + user).set({ role: value, active, since: 0 });
const op = (kind, extra = {}) => ({ kind, operationId: randomUUID(), ...extra });
const status = db.doc('userModerationStatus/subject');
const race = async (ops) => {
  const results = await Promise.allSettled(ops);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
};
try {
  console.log('START T02-T10 SDK');
  await role('reviewer', 'reviewer');
  assert.deepEqual((await admin('reviewer', { kind: 'list' })).rows, []);
  console.log('PERF', JSON.stringify({ rows: 0, pages: 1 }));
  await profile('subject');
  await db.doc('matches/pair').set({ memberUids: [uid, 'subject'] });
  await db
    .doc('matches/pair/messages/real')
    .set({ fromUid: 'subject', text: 'fixture', sentAt: Timestamp.now() });
  await db.doc('matches/pair/messages/self').set({ fromUid: uid });
  const send = () => safety.run(request({ ...report, actor: uid }));
  const reports = await Promise.all(Array.from({ length: 8 }, send));
  const { caseId } = reports[0];
  assert.ok(reports.every((x) => x.caseId === caseId));
  assert.equal(await count('reports'), 1);
  assert.equal(await count('reportReviews'), 1);
  assert.equal((await admin('reviewer', { kind: 'list' })).rows.length, 1);
  console.log('PERF', JSON.stringify({ rows: 1, pages: 1 }));
  const original = await db.doc('reports/' + caseId).get();
  assert.ok(original.get('createdAt') instanceof Timestamp && original.get('evidence.verified'));
  await denied(call(uid, { ...report, details: 'changed' }), 'already-exists');
  for (const extra of [
    { target: uid },
    { reporterUid: 'x' },
    { details: 'x'.repeat(2001) },
    { matchId: '../x' },
    { reason: 'bad' },
    { createdAt: 1 },
  ])
    await denied(call(uid, { ...report, ...extra }), 'invalid-argument');
  for (const messageId of ['self', 'missing'])
    await denied(call(uid, { ...report, messageId, operationId: messageId }));
  await denied(call('outsider', report));
  await db.doc('blocks/subject_' + uid).set({ active: true });
  await db.doc('accountDeletionRequests/subject').set({ status: 'completed' });
  await call(uid, { ...report, operationId: 'previous' });
  const contact = await call(uid, { ...report, operationId: 'contact', messageId: undefined });
  assert.equal((await db.doc('reports/' + contact.caseId).get()).get('evidence.verified'), false);
  await db.doc('blocks/subject_' + uid).delete();
  await db.doc('accountDeletionRequests/subject').delete();
  console.log('PASS T02-T05 T07-T10 retries=8 duplicates=0');
  console.log('START T11-T18 T23 T32-T38');
  await db.doc('profiles/' + uid).set({ admin: true });
  await denied(moderate.run(request(op('list'))));
  await denied(moderate.run(request(op('list', { role: 'supervisor' }))), 'invalid-argument');
  await role(uid, 'reviewer');
  await role('reviewer', 'reviewer');
  await role('boss', 'supervisor');
  await role('other', 'supervisor');
  await role('audit', 'auditor');
  await moderate.run(request(op('list')));
  await denied(admin(uid, { kind: 'view', caseId }));
  await role(uid, 'reviewer', false);
  await denied(moderate.run(request(op('list'))));
  await denied(admin('audit', { kind: 'view', caseId }));
  await admin('audit', { kind: 'audit' });
  await denied(admin('reviewer', { kind: 'audit' }));
  const claim = { kind: 'claim', caseId, version: 0 };
  for (const time of [now() - 301, now() + 60, NaN]) await denied(admin('reviewer', claim, time));
  await admin('reviewer', { kind: 'view', caseId });
  const prior = await count('moderationAudit');
  await race([admin('reviewer', claim), admin('reviewer', claim)]);
  assert.equal(await count('moderationAudit'), prior + 1);
  const decision = { caseId, generation: 0, reason: 'spam', version: 1 };
  const { proposalId } = await admin('reviewer', { ...decision, kind: 'propose' });
  const approve = { proposalId, ...decision, kind: 'approve', version: 2 };
  await denied(admin('reviewer', approve));
  const create = Transaction.prototype.create;
  Transaction.prototype.create = function (ref, data) {
    if (ref.parent.id === 'moderationAudit') throw Error('audit failure');
    return create.call(this, ref, data);
  };
  try {
    await assert.rejects(admin('boss', approve), /audit failure/);
  } finally {
    Transaction.prototype.create = create;
  }
  assert.equal((await status.get()).exists, false);
  const approval = op('approve', approve);
  await Promise.all([admin('boss', approval), admin('boss', approval)]);
  assert.equal((await status.get()).get('generation'), 1);
  assert.equal(await available('subject'), false);
  assert.deepEqual(await call('subject', { kind: 'summary' }), {
    action: 'ban',
    generation: 1,
    until: null,
  });
  await denied(call('subject', { kind: 'summary', target: uid }), 'invalid-argument');
  await admin('reviewer', { ...claim, caseId: contact.caseId });
  await denied(
    admin('reviewer', { ...decision, caseId: contact.caseId, kind: 'decide', action: 'warn' }),
    'failed-precondition',
  );
  const appeal = op('appeal', { text: 'request', generation: 1 });
  const a = await call('subject', appeal);
  assert.deepEqual(await call('subject', appeal), a);
  await denied(call('subject', op('appeal', { text: 'more', generation: 1 })), 'already-exists');
  await denied(call('subject', { ...appeal, text: '' }), 'invalid-argument');
  assert.equal(await available('subject'), false);
  console.log('PASS T11-T18 T23 T32-T37 audit failure rollback, generation=1');
  console.log('START T39-T45');
  const { changeRequest } = r('./lib/accountDeletionLifecycle');
  await changeRequest(db, 'subject', false, null, { auth_time: now() });
  const deletion = db.doc('accountDeletionRequests/subject');
  await changeRequest(db, 'subject', true, (await deletion.get()).get('requestGeneration'), {
    auth_time: now(),
  });
  assert.equal((await deletion.get()).get('status'), 'cancelled');
  assert.equal(await available('subject'), false);
  const discovered = await r('./lib/discovery').discoverPage.run(request({ cursor: null }));
  assert.ok(!discovered.profiles.some((x) => x.uid === 'subject'));
  console.log('PASS T39 T42 cancellation and discovery');

  await call('subject', {
    kind: 'report',
    target: 'subject2',
    reason: 'spam',
    operationId: 'test',
  }).then(
    () => assert.fail(),
    (e) => assert.equal(e.code, 'permission-denied'),
  );
  await profile('subject2');
  await call('subject', {
    kind: 'report',
    target: 'subject2',
    reason: 'spam',
    operationId: 'test',
  });
  const swipe = { kind: 'swipe', target: 'subject2', action: 'connect' };
  await denied(call('subject', swipe));
  const msg = { kind: 'message', matchId: 'pair', messageId: 'm', text: 'message' };
  await denied(call(uid, msg));
  for (const [fromUid, toUid] of [
    ['subject', 'peer'],
    ['peer', 'subject'],
  ])
    await db
      .doc('swipes/' + fromUid + '_' + toUid)
      .set({ fromUid, toUid, action: 'connect', createdAt: Timestamp.now() });
  const after = await db.doc('swipes/subject_peer').get();
  await r('./lib/matchCreation').createMatchForMutualConnect.run({
    params: { swipeId: after.id },
    data: { after },
  });
  assert.equal((await db.doc('matches/peer_subject').get()).exists, false);
  await r('./lib/unread').incrementUnreadForMessage.run({
    params: { matchId: 'pair', messageId: 'real' },
    data: await db.doc('matches/pair/messages/real').get(),
  });
  assert.equal(await count('notificationOutbox'), 0);
  assert.equal((await db.doc('matches/pair/memberStates/' + uid).get()).exists, false);
  await denied(
    r('./lib/push/registration').applyRegistration(db, 'subject', {
      uid: 'subject',
      action: 'register',
      token: 'ExpoPushToken[synthetic]',
      secret: 'e'.repeat(64),
      sequence: 1,
      platform: 'ios',
    }),
    'failed-precondition',
  );
  const key = 'message_received:pair:real:' + uid;
  const out = db.doc('notificationOutbox/' + key);
  await out.set({
    type: 'message_received',
    senderUid: 'subject',
    recipientUid: uid,
    matchId: 'pair',
    messageId: 'real',
    idempotencyKey: key,
    status: 'retryable_failed',
    nextAttemptAt: Timestamp.fromMillis(0),
    retryCount: 1,
    devices: [
      { state: 'accepted', ticketId: 'one', tokenId: 'a', generation: 'a' },
      { state: 'delivery_unknown', tokenId: 'b', generation: 'b' },
    ],
  });
  let sends = 0;
  await r('./lib/pushProcessor').processOutboxById(db, key, {
    name: 'fake',
    sendPushBatch: async () => {
      sends++;
      return [];
    },
  });
  assert.equal(sends, 0);
  assert.ok((await out.get()).get('devices').some((x) => x.state === 'delivery_unknown'));
  assert.ok((await out.get()).get('devices').some((x) => x.state === 'accepted'));
  const overturn = {
    kind: 'overturn',
    caseId: a.caseId,
    generation: 1,
    version: 0,
    reason: 'error',
  };
  await denied(admin('boss', overturn));
  await db.doc('accountDeletionRequests/subject').set({ status: 'completed' });
  await admin('other', overturn);
  assert.equal(await available('subject'), false);
  await db.doc('accountDeletionRequests/subject').delete();
  assert.equal(await available('subject'), true);
  console.log('PASS T38 T40 T43-T45');
  console.log('START T19-T22');
  for (const [generation, action] of [
    [2, 'no_action'],
    [2, 'warn'],
    [3, 'restrict'],
    [4, 'suspend'],
  ]) {
    const result = await call('additional-' + action, {
      kind: 'report',
      target: 'subject',
      operationId: 'one',
      reason: 'other',
    });
    await admin('other', { ...claim, caseId: result.caseId });
    await admin('other', {
      ...decision,
      kind: 'decide',
      action,
      caseId: result.caseId,
      generation,
      durationMinutes: 5,
    });
    assert.equal(await available('subject'), ['warn', 'no_action'].includes(action));
    if (action === 'restrict') await denied(call('subject', swipe));
  }
  const suspended = (await status.get()).data();
  assert.equal(effectiveAction(suspended, 'subject', suspended.until.toMillis() - 1), 'suspend');
  assert.equal(effectiveAction(suspended, 'subject', suspended.until.toMillis()), 'none');
  await denied(admin('other', overturn), 'failed-precondition');
  console.log('PASS T19-T22');
  console.log('START T24-T31');
  for (const [kind, max] of [
    ['connect', 30],
    ['message', 20],
    ['report', 5],
  ]) {
    const who = 'rate' + kind;
    const operation = (i) =>
      kind === 'connect'
        ? { ...swipe, target: 'contact' + i }
        : kind === 'message'
          ? { ...msg, matchId: 'rate', messageId: 'm' + i }
          : { kind, operationId: 'op' + i, target: 'subject2', reason: 'spam' };
    await db.doc('matches/rate').set({ memberUids: [who, 'peer'] });
    for (let i = 1; i < max; i++) await call(who, operation(i));
    await race([call(who, operation(max)), call(who, operation(max + 1))]);
    await call(who, operation(1));
    await assert.rejects(
      call(who, operation(max + 2)),
      (e) => e.code === 'resource-exhausted' && e.details.retryAt > Date.now(),
    );
    console.log('quota', kind, max);
  }
  const counter = db.doc('usageLimits/' + digest('window', 'report'));
  const consumeAt = (time) => db.runTransaction((tx) => consume(db, tx, 'window', 'report', time));
  await assert.rejects(
    db.runTransaction(async (tx) => {
      await consume(db, tx, 'window', 'report', 1);
      throw Error('rollback');
    }),
  );
  assert.equal((await counter.get()).exists, false);
  await counter.set({ times: [0, 0, 0, 0, 0] });
  await denied(consumeAt(3599999), 'resource-exhausted');
  await consumeAt(3600000);
  await counter.set({ times: ['broken'] });
  await denied(consumeAt(4000000), 'failed-precondition');
  console.log('PASS T24-T29 T31');
  console.log('START T48');
  const reviews = db.collection('reportReviews');
  for (const size of [51, 101, 1001]) {
    const start = Date.now();
    const present = await count('reportReviews');
    for (let i = present; i < size; i += 200) {
      const batch = db.batch();
      for (let j = i; j < Math.min(i + 200, size); j++)
        batch.create(reviews.doc('bulk' + j), {
          createdAt: Timestamp.fromMillis(1),
          state: 'submitted',
          version: 0,
        });
      await batch.commit();
    }
    let cursor = null,
      pages = 0;
    const seen = new Set();
    do {
      const page = await admin('reviewer', { kind: 'list', cursor });
      assert.ok(page.rows.length <= 50);
      for (const row of page.rows) {
        assert.ok(!seen.has(row.id));
        seen.add(row.id);
      }
      cursor = page.cursor;
      pages++;
      assert.ok(pages < 25);
    } while (cursor);
    assert.equal(seen.size, await count('reportReviews'));
    console.log('PERF', JSON.stringify({ rows: seen.size, pages, elapsed: Date.now() - start }));
  }
  await reviews.doc('corrupt').set({ createdAt: 'bad' });
  await reviews.doc('malformed').set({ createdAt: Timestamp.now(), state: 1 });
  const safePage = await admin('reviewer', { kind: 'list' });
  assert.ok(
    safePage.rows.length > 0 && !safePage.rows.some((x) => ['malformed', 'corrupt'].includes(x.id)),
  );
  console.log('PASS T48');
} finally {
  await db.terminate();
}
