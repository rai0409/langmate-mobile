import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';
const load = createRequire(new URL('../functions/package.json', import.meta.url));
assert.equal(load('./lib/config/isolation').localRuntime(), true);
assert.equal(process.env.PUSH_PROVIDER, 'fake');
const { initializeApp, deleteApp } = load('firebase-admin/app');
const { Timestamp, getFirestore } = load('firebase-admin/firestore');
const { safetyOperation } = load('./lib/safety');
const app = initializeApp({ projectId: 'demo-langmate' });
const db = getFirestore(app);
after(async () => {
  await db.terminate();
  await deleteApp(app);
});

async function observe(kind, actorValid, peerValid) {
  const actor = randomUUID();
  const peer = randomUUID();
  const members = [actor, peer].sort();
  const matchId = members.join('_');
  const match = db.doc('matches/' + matchId);
  const connect = kind === 'connect';
  const action = connect
    ? { kind: 'swipe', action: 'connect', target: peer }
    : { kind: 'message', matchId, messageId: 'm1', text: 'synthetic' };
  const effect = connect
    ? db.doc('swipes/' + actor + '_' + peer)
    : match.collection('messages').doc('m1');
  const limit = db.doc(
    'usageLimits/' +
      createHash('sha256')
        .update(JSON.stringify([actor, kind]))
        .digest('hex'),
  );
  const batch = db.batch();
  for (const [uid, valid] of [
    [actor, actorValid],
    [peer, peerValid],
  ]) {
    batch.create(db.doc('profiles/' + uid), { uid, isDiscoverable: true });
    const version = 'ja-2026-12-14-draft1';
    batch.create(db.doc('policyReceipts/' + uid + '/versions/' + version), {
      uid,
      version,
      hash: '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c',
      status: 'draft',
      adult: valid,
      acceptedAt: Timestamp.fromMillis(1797000000000),
      ...(!valid && !connect ? { adult: true, version: 'old' } : {}),
    });
  }
  if (!connect) batch.create(match, { memberUids: members, matchId });
  await batch.commit();
  const before = await match.get();
  assert.equal(before.exists, !connect);
  assert.equal((await effect.get()).exists, false);
  assert.equal((await limit.get()).exists, false);
  const [result] = await Promise.allSettled([safetyOperation(db, actor, action)]);
  if (result.status === 'rejected' && result.reason.code !== 'permission-denied')
    throw result.reason;
  const [written, quota, summary] = await db.getAll(effect, limit, match);
  if (written.exists) {
    assert.equal(written.get('fromUid'), actor);
    assert.equal(
      connect ? written.get('toUid') : written.get('text'),
      connect ? peer : 'synthetic',
    );
  }
  if (quota.exists) {
    assert.equal(quota.get('kind'), kind);
    assert.equal(quota.get('uid'), actor);
    assert.equal(quota.get('times').length, 1);
  }
  return {
    result: result.status === 'fulfilled' ? result.value : result.reason.code,
    write: written.exists,
    quota: quota.exists,
    summaryChanged: before.exists ? !before.updateTime.isEqual(summary.updateTime) : summary.exists,
  };
}

for (const [id, kind, defect] of [
  ['CONSENT-01', 'connect', 'adult=false'],
  ['CONSENT-02', 'message', 'old version'],
]) {
  test(
    id + ' reject ' + kind + ' with peer ' + defect + ' before committing any effects',
    async () => {
      const denied = {
        result: 'permission-denied',
        write: false,
        quota: false,
        summaryChanged: false,
      };
      assert.deepEqual(
        await observe(kind, true, true),
        {
          result: true,
          write: true,
          quota: true,
          summaryChanged: kind === 'message',
        },
        'both valid control',
      );
      assert.deepEqual(await observe(kind, false, true), denied, 'invalid caller control');
      assert.deepEqual(await observe(kind, true, false), denied, 'PR08 FIX01 invalid peer');
    },
  );
}
