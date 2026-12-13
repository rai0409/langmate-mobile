import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const r = createRequire(process.cwd() + '/functions/package.json');
assert.ok(r('./lib/config/isolation').localRuntime());
r('firebase-admin/app').initializeApp({ projectId: 'demo-langmate' });
const db = r('firebase-admin/firestore').getFirestore();
const { moderate } = r('./lib/moderation');
const { safety } = r('./lib/safety');
async function identity() {
  const response = await fetch(
    'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnSecureToken: true }),
    },
  );
  const { localId: uid, idToken } = await response.json();
  const request = (data) => ({
    data,
    auth: { uid },
    rawRequest: { get: () => 'Bearer ' + idToken },
  });
  return {
    uid,
    role: (role, active = true) => db.doc('moderationRoles/' + uid).set({ role, active, since: 0 }),
    admin: (data) => moderate.run(request({ operationId: randomUUID(), ...data })),
    user: (data) => safety.run(request({ actor: uid, ...data })),
  };
}
try {
  const [a, b, c, target, reporter] = await Promise.all(Array.from({ length: 5 }, identity));
  await a.role('reviewer');
  await b.role('supervisor');
  await c.role('supervisor');
  await db.doc('matches/pair').set({ memberUids: [reporter.uid, target.uid] });
  await db.doc('matches/pair/messages/one').set({ fromUid: target.uid, text: 'synthetic' });
  const report = {
    kind: 'report',
    target: target.uid,
    reason: 'spam',
    matchId: 'pair',
    messageId: 'one',
    operationId: 'same',
  };
  const { caseId } = await reporter.user(report);
  const { Transaction } = r('firebase-admin/firestore');
  const evidence = { kind: 'evidenceView', caseId };
  const deny = async (promise) =>
    assert.rejects(promise, (e) =>
      ['failed-precondition', 'permission-denied', 'invalid-argument'].includes(e.code),
    );
  const fault = async (method, path, fn) => {
    const original = Transaction.prototype[method];
    Transaction.prototype[method] = function (ref, ...args) {
      if (ref.parent?.id === path) throw Error('injected');
      return original.call(this, ref, ...args);
    };
    try {
      await fn();
    } finally {
      Transaction.prototype[method] = original;
    }
  };
  assert.deepEqual(await a.admin(evidence), { status: 'available', text: 'synthetic' });
  await deny(target.admin(evidence));
  await reporter.role('reviewer');
  await deny(reporter.admin(evidence));
  await a.role('auditor');
  await deny(a.admin(evidence));
  await a.role('reviewer', false);
  await deny(a.admin(evidence));
  await a.role('reviewer');
  await deny(a.admin({ ...evidence, messageId: 'two' }));
  await fault('get', 'messages', async () =>
    assert.deepEqual(await a.admin(evidence), { status: 'read_failed' }),
  );
  await fault('create', 'moderationAudit', () => assert.rejects(a.admin(evidence), /injected/));
  const audits = await db.collection('moderationAudit').where('kind', '==', 'evidenceView').get();
  assert.equal(audits.size, 2);
  assert.ok(!JSON.stringify(audits.docs.map((d) => d.data())).includes('synthetic'));
  const pair = db.doc('matches/pair');
  await pair.update({ memberUids: [target.uid, c.uid] });
  assert.deepEqual(await a.admin(evidence), { status: 'identity_mismatch' });
  await pair.update({ memberUids: [target.uid, reporter.uid] });
  await pair.collection('messages').doc('one').update({ fromUid: c.uid });
  assert.deepEqual(await a.admin(evidence), { status: 'identity_mismatch' });
  await pair.collection('messages').doc('one').delete();
  assert.deepEqual(await a.admin(evidence), { status: 'missing' });
  console.log('PASS R1-T13..16 available=1 read_failed=1 audits=2 mismatch=2 missing=1');
  for (const uid of ['left', 'right'])
    await db.doc('profiles/' + uid).set({ uid, isDiscoverable: true });
  for (const uid of ['left', 'right']) {
    const data = { kind: 'report', target: uid, reason: 'other', operationId: randomUUID() };
    const result = await reporter.user(data);
    assert.deepEqual(await reporter.user(data), result);
    assert.deepEqual(await a.admin({ ...evidence, caseId: result.caseId }), {
      status: 'insufficient_evidence',
    });
  }
  for (const name of ['reports', 'reportReviews'])
    assert.equal((await db.collection(name).get()).size, 3);
  assert.equal((await db.collection('usageLimits').get()).docs[0].get('times').length, 3);
  console.log(
    'PASS R1-T18..20 chat + two profile reports, two retries: originals=reviews=charges=3',
  );
  await a.admin({ kind: 'claim', caseId, version: 0 });
  const proposal = { kind: 'propose', caseId, version: 1, generation: 0, reason: 'spam' };
  const old = await a.admin(proposal);
  const approval = { ...proposal, kind: 'approve', version: 2, proposalId: old.proposalId };
  for (const change of [
    { reason: 'harassment' },
    { generation: 1 },
    { version: 1 },
    { action: 'warn' },
    { proposalId: 'stale' },
  ])
    await deny(b.admin({ ...approval, ...change }));
  for (const args of [['reviewer', false], ['supervisor'], ['reviewer']]) {
    await a.role(...args);
    await deny(b.admin(approval));
  }
  await b.admin({ ...approval, kind: 'cancelProposal' });
  await b.admin({ kind: 'assign', caseId, assignee: a.uid, version: 3 });
  const fresh = await a.admin({ ...proposal, version: 4, reason: 'harassment' });
  await deny(b.admin({ ...approval, version: 5, reason: 'harassment' }));
  const approve = { ...approval, proposalId: fresh.proposalId, reason: 'harassment', version: 5 };
  const race = await Promise.allSettled([b.admin(approve), c.admin(approve)]);
  assert.equal(race.filter((v) => v.status === 'fulfilled').length, 1);
  const status = db.doc('userModerationStatus/' + target.uid);
  const saved = (await status.get()).data();
  assert.equal(saved.reason, 'harassment');
  assert.equal(saved.generation, 1);
  assert.equal(saved.origin.proposalId, fresh.proposalId);
  for (const kind of ['approve', 'cancelProposal'])
    assert.equal((await db.collection('moderationAudit').where('kind', '==', kind).get()).size, 1);
  console.log(
    'PASS R1-T02..06 old role, reason and version denied, cancel + assign + repropose, race=1/2 generation=1',
  );
  const appeal = await target.user({
    kind: 'appeal',
    text: 'request',
    operationId: 'same',
    generation: 1,
  });
  await a.role('supervisor');
  await reporter.role('supervisor');
  await target.role('supervisor');
  const overturn = {
    kind: 'overturn',
    caseId: appeal.caseId,
    version: 0,
    generation: 1,
    reason: 'error',
  };
  const [winner, independent] = saved.decider === b.uid ? [b, c] : [c, b];
  for (const actor of [a, winner, reporter, target]) {
    for (const kind of ['appealView', 'uphold', 'overturn'])
      await deny(actor.admin({ ...overturn, kind }));
    await deny(actor.admin({ ...overturn, kind: 'revoke', caseId, version: 6 }));
  }
  await status.update({ origin: null });
  await deny(independent.admin(overturn));
  await status.set(saved);
  await fault('create', 'moderationAudit', () =>
    assert.rejects(independent.admin(overturn), /injected/),
  );
  assert.equal((await status.get()).get('revoked'), false);
  await independent.admin({ ...overturn, kind: 'appealView' });
  await independent.admin(overturn);
  await deny(independent.admin(overturn));
  assert.equal((await status.get()).get('generation'), 2);
  assert.equal((await status.get()).get('revoked'), true);
  console.log(
    'PASS R1-T08..11 16 conflicts rejected, legacy, failed audit, stale denied, independent overturn generation=2',
  );
} finally {
  await db.terminate();
}
