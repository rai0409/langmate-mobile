import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import test, { after } from 'node:test';

const load = createRequire(new URL('../functions/package.json', import.meta.url));
assert.equal(load('./lib/config/isolation').localRuntime(), true);
assert.equal(process.env.PUSH_PROVIDER, 'fake');
const { initializeApp, deleteApp } = load('firebase-admin/app');
const { Timestamp, getFirestore } = load('firebase-admin/firestore');
const { safetyOperation } = load('./lib/safety');
const { changeRequest } = load('./lib/accountDeletionLifecycle');
const { processDeletion } = load('./lib/accountDeletionProcessor');
const { finishObservation, completionNotificationEligible } = load(
  './lib/accountDeletionFinalization',
);
const app = initializeApp({ projectId: 'demo-langmate' });
const db = getFirestore(app);
after(async () => {
  await db.terminate();
  await deleteApp(app);
});

async function unchanged(before) {
  assert.equal(before.exists, true);
  const after = await before.ref.get();
  assert.deepEqual(after.data(), before.data());
  assert.ok(before.updateTime.isEqual(after.updateTime));
}

test('MOD-01 block stops both senders but preserves a single report after evidence changes', async () => {
  const [a, b] = [randomUUID(), randomUUID()].sort();
  const matchId = a + '_' + b;
  const match = db.doc('matches/' + matchId);
  const messages = match.collection('messages');
  const batch = db.batch();
  batch.create(match, { memberUids: [a, b], matchId });
  for (const uid of [a, b]) {
    const version = 'ja-2026-12-14-draft1';
    batch.create(db.doc('policyReceipts/' + uid + '/versions/' + version), {
      uid,
      version,
      status: 'draft',
      adult: true,
      acceptedAt: Timestamp.fromMillis(1797000000000),
      hash: '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c',
    });
  }
  await batch.commit();
  const send = (uid, messageId) =>
    safetyOperation(db, uid, {
      kind: 'message',
      text: 'synthetic-content-782',
      messageId,
      matchId,
    });
  const quota = async (uid, kind) => {
    const rows = await db.collection('usageLimits').where('uid', '==', uid).get();
    const hits = rows.docs.filter((row) => row.get('kind') === kind);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].get('times').length, 1);
    return hits[0];
  };
  for (const uid of [a, b]) assert.equal(await send(uid, uid), true);
  const before = [await match.get(), await quota(a, 'message'), await quota(b, 'message')];
  const evidence = await messages.doc(b).get();
  assert.equal(evidence.get('fromUid'), b);
  await db.doc('blocks/' + matchId).create({ blockerUid: a, blockedUid: b });
  for (const uid of [a, b]) {
    await assert.rejects(send(uid, 'new-' + uid), { code: 'permission-denied' });
  }
  assert.deepEqual((await messages.get()).docs.map((d) => d.id).sort(), [a, b]);
  for (const snap of before) await unchanged(snap);

  const input = {
    kind: 'report',
    operationId: 'stable',
    target: b,
    reason: 'spam',
    matchId,
    messageId: b,
  };
  const response = await safetyOperation(db, a, input);
  assert.match(response.caseId, /^[0-9a-f]{64}$/);
  const original = await db.doc('reports/' + response.caseId).get();
  const review = await db.doc('reportReviews/' + response.caseId).get();
  assert.equal(original.get('evidence.verified'), true);
  assert.equal(original.get('evidence.message'), b);
  assert.ok(original.get('evidence.messageVersion').isEqual(evidence.updateTime));
  assert.equal(review.get('state'), 'submitted');
  assert.equal(review.get('target'), b);
  assert.equal(review.get('reporter'), a);
  assert.ok(!JSON.stringify([original.data(), review.data()]).includes('synthetic-content-782'));
  const charge = await quota(a, 'report');
  await evidence.ref.update({ text: 'synthetic-replacement' });
  assert.deepEqual(await safetyOperation(db, a, input), response);
  await assert.rejects(safetyOperation(db, a, { ...input, reason: 'other' }), {
    code: 'already-exists',
  });
  for (const snap of [original, review, charge]) await unchanged(snap);
  for (const [collection, field] of [
    ['reports', 'reporterUid'],
    ['reportReviews', 'reporter'],
  ]) {
    assert.deepEqual(
      (await db.collection(collection).where(field, '==', a).get()).docs.map((d) => d.id),
      [response.caseId],
    );
  }
});

test('DELETE-01 overdue cancellation fences an old scheduled claim even when the new generation is due', async () => {
  const uid = randomUUID();
  const request = db.doc('accountDeletionRequests/' + uid);
  const profile = db.doc('profiles/' + uid);
  await profile.create({ uid, isDiscoverable: true });
  const firstTime = 1800000000000;
  const grace = 7 * 86400000;
  const submit = (time, generation) =>
    changeRequest(db, uid, false, generation, { auth_time: Math.floor(time / 1000) }, () => time);
  await submit(firstTime, null);
  const first = await request.get();
  const old = first.get('requestGeneration');
  assert.match(old, /^v2:/);
  assert.equal(first.get('scheduledFor').toMillis(), firstTime + grace);
  const late = firstTime + grace + 1;
  await changeRequest(db, uid, true, old, { auth_time: firstTime / 1000 }, () => late);
  const cancelled = await request.get();
  assert.equal(cancelled.get('status'), 'cancelled');
  assert.equal(cancelled.get('cancelledAt').toMillis(), late);
  await submit(late + 1, old);
  const second = await request.get();
  const current = second.get('requestGeneration');
  assert.match(current, /^v2:/);
  assert.notEqual(current, old);
  assert.equal(second.get('previousGeneration'), old);
  const due = late + 1 + grace;
  for (const name of ['scheduledFor', 'nextAttemptAt'])
    assert.equal(second.get(name).toMillis(), due);
  const visible = await profile.get();
  const sideEffects = [];
  const adapter = {
    now: () => due,
    deletePrefix: async (id) => {
      sideEffects.push(['storage', id]);
      return 0;
    },
    deleteAuth: async (id) => {
      sideEffects.push(['auth', id]);
    },
  };
  await processDeletion(uid, db, adapter, old);
  await unchanged(second);
  await unchanged(visible);
  assert.deepEqual(sideEffects, []);
  await processDeletion(uid, db, adapter, current);
  const done = await request.get();
  assert.equal(done.get('status'), 'completed');
  assert.equal(done.get('requestGeneration'), current);
  assert.equal(done.get('attemptCount'), 1);
  assert.equal((await profile.get()).exists, false);
  assert.deepEqual(sideEffects, [
    ['storage', uid],
    ['auth', uid],
  ]);
  assert.equal(completionNotificationEligible(done.get('status')), false);
});

test('DELETE-02 same generation with changed source version rejects delayed finalization', async () => {
  const uid = randomUUID(),
    generation = 'v2:' + randomUUID(),
    run = 'observer-A';
  const req = db.doc('accountDeletionRequests/' + uid);
  const record = db.doc('accountDeletionFinalizations/' + uid);
  await req.create({
    uid,
    requestedBy: uid,
    requestId: uid,
    lifecycleVersion: 2,
    requestGeneration: generation,
    status: 'completed',
  });
  const prior = await req.get();
  await record.create({
    generation,
    runId: run,
    sourceVersion: prior.updateTime,
    status: 'pending_verification',
  });
  const pending = await record.get();
  await req.update({ updatedAt: Timestamp.fromMillis(1800000000000) });
  const next = await req.get();
  assert.ok(!next.updateTime.isEqual(prior.updateTime));
  assert.equal(
    await finishObservation(prior, generation, run, { storage: 'absent' }),
    'state_changed',
  );
  await unchanged(pending);
  assert.equal(
    await finishObservation(next, generation, run, { storage: 'absent' }),
    'state_changed',
  );
  await unchanged(pending);
  await record.update({ sourceVersion: next.updateTime, runId: 'observer-B' });
  const observations = {
    storage: 'present',
    auth: 'identity_unknown',
    recipientUid: 'external_unknown',
  };
  assert.equal(
    await finishObservation(next, generation, 'observer-B', observations),
    'verification_blocked',
  );
  const result = await record.get();
  assert.equal(result.get('status'), 'verification_blocked');
  assert.deepEqual(result.get('results'), observations);
  const reasons = result.get('reasons');
  for (const reason of [
    'storage_present',
    'auth_identity_unknown',
    'recipientUid_external_unknown',
    'late_upload_path_open',
    'cloud_validation_missing',
    'orphan_member_state_scope_unconfirmed',
    'policy_unapproved',
    'operational_evidence_missing',
  ])
    assert.ok(reasons.includes(reason), reason);
  assert.equal(completionNotificationEligible(result.get('status')), false);
  assert.equal(
    await finishObservation(next, generation, 'observer-B', { storage: 'absent' }),
    'state_changed',
  );
  await unchanged(result);
  await unchanged(next);
});
