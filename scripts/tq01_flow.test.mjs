import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';

const load = createRequire(new URL('../functions/package.json', import.meta.url));
assert.equal(load('./lib/config/isolation').localRuntime(), true);
assert.equal(process.env.PUSH_PROVIDER, 'fake');
const { initializeApp, deleteApp } = load('firebase-admin/app');
const { getFirestore, Timestamp } = load('firebase-admin/firestore');
const { safetyOperation } = load('./lib/safety');
const { version, hash } = load('./lib/policy');

test('FLOW-01 message boundaries, replay and conflict preserve later summary and quota', async (t) => {
  const app = initializeApp({ projectId: 'demo-langmate' });
  const db = getFirestore(app);
  t.after(async () => {
    await db.terminate();
    await deleteApp(app);
  });
  const actor = 'tqFlowA',
    peer = 'tqFlowB';
  const pair = db.doc('matches/tqFlowA_tqFlowB');
  const messages = pair.collection('messages');
  const quota = db.doc(
    'usageLimits/' +
      createHash('sha256')
        .update(JSON.stringify([actor, 'message']))
        .digest('hex'),
  );
  for (const uid of [actor, peer])
    await safetyOperation(db, uid, {
      kind: 'acceptPolicy',
      version,
      hash,
      agree: true,
      adult: true,
    });
  await pair.create({ memberUids: [actor, peer] });
  const send = (messageId, text) =>
    safetyOperation(db, actor, { kind: 'message', matchId: pair.id, messageId, text });
  const empty = await pair.get();
  const limit = 'あ'.repeat(1999) + 'A';
  const previous = limit.slice(1);
  for (const invalid of ['', ' \t\u3000', limit + 'B']) {
    await assert.rejects(send('invalid', invalid), { code: 'invalid-argument' });
  }
  assert.equal((await quota.get()).exists, false);
  assert.equal((await messages.get()).size, 0);
  assert.ok(empty.updateTime.isEqual((await pair.get()).updateTime));
  assert.equal(await send('first', previous), true);
  assert.equal(await send('latest', limit), true);
  const refs = [pair, quota, messages.doc('first'), messages.doc('latest')];
  const committed = await db.getAll(...refs);
  const [summary, usage, first, latest] = committed;
  assert.equal(first.get('text'), previous);
  assert.equal(latest.get('text'), limit);
  assert.equal(usage.get('times').length, 2);
  assert.equal(summary.get('lastMessageId'), 'latest');
  assert.equal(summary.get('lastMessage'), limit);
  assert.ok(latest.get('sentAt') instanceof Timestamp);
  for (const field of ['lastSentAt', 'updatedAt'])
    assert.ok(latest.get('sentAt').isEqual(summary.get(field)));
  async function unchanged() {
    const current = await db.getAll(...refs);
    for (const [i, doc] of current.entries())
      assert.ok(committed[i].updateTime.isEqual(doc.updateTime), doc.ref.path);
    assert.equal((await messages.get()).size, 2);
  }
  assert.equal(await send('first', previous), true);
  await unchanged();
  await assert.rejects(send('first', limit), { code: 'already-exists' });
  await unchanged();
});
