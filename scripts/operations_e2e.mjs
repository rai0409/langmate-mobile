import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { initializeApp } from 'firebase/app';
import { initializeAuth, connectAuthEmulator, signInAnonymously } from 'firebase/auth';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';
import { getFirestore, connectFirestoreEmulator, doc, setDoc, terminate } from 'firebase/firestore';
const r = createRequire(new URL('../functions/package.json', import.meta.url));
assert.ok(r('./lib/config/isolation').localRuntime());
const { version, hash, premium, receipt } = r('./lib/policy');
r('firebase-admin/app').initializeApp({ projectId: 'demo-langmate' });
const db = r('firebase-admin/firestore').getFirestore();
const { Timestamp } = r('firebase-admin/firestore');
const app = initializeApp({ projectId: 'demo-langmate', apiKey: 'demo' });
const auth = initializeAuth(app);
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
const fn = getFunctions(app, 'asia-northeast1');
connectFunctionsEmulator(fn, '127.0.0.1', 5001);
const client = getFirestore(app);
connectFirestoreEmulator(client, '127.0.0.1', 8080);
const safety = httpsCallable(fn, 'safety');
const payload = { kind: 'acceptPolicy', adult: true, agree: true, version, hash };
try {
  await assert.rejects(safety({ ...payload, actor: 'other' }), {
    code: 'functions/unauthenticated',
  });
  const { uid } = (await signInAnonymously(auth)).user;
  const call = (d) => safety({ actor: uid, ...d }).then((v) => v.data);
  const access = () => call({ kind: 'access' });
  assert.equal((await access()).accepted, false);
  const ref = receipt(db, uid);
  for (const patch of [
    { actor: 'other' },
    { adult: false },
    { agree: false },
    { adult: 1 },
    { uid: 'other' },
    { version: 'old' },
    { hash: 'wrong' },
    { acceptedAt: 1 },
  ])
    await assert.rejects(call({ ...payload, ...patch }), (e) =>
      [
        'functions/permission-denied',
        'functions/failed-precondition',
        'functions/invalid-argument',
      ].includes(e.code),
    );
  assert.equal((await ref.get()).exists, false);
  await assert.rejects(call({ kind: 'swipe', action: 'connect', target: 'other' }), {
    code: 'functions/permission-denied',
  });
  await assert.rejects(httpsCallable(fn, 'discoverPage')({ cursor: null }), {
    code: 'functions/permission-denied',
  });
  await db.doc('profiles/other').set({ uid: 'other', isDiscoverable: true });
  await call({ kind: 'report', target: 'other', operationId: 'safety', reason: 'spam' });
  await setDoc(doc(client, 'blocks', uid + '_other'), {
    blockerUid: uid,
    blockedUid: 'other',
    createdAt: new Date(),
  });
  console.log(
    'PASS unauthenticated, forged UID, age, agreement, clock, stale hash or version denied; safety preserved',
  );
  const before = (await ref.get()).readTime;
  await Promise.all([call(payload), call(payload)]);
  const first = await ref.get();
  assert.equal(first.get('uid'), uid);
  const acceptedAt = first.get('acceptedAt');
  assert.ok(
    acceptedAt instanceof Timestamp &&
      acceptedAt.toMillis() >= Math.floor(before.toMillis()) &&
      acceptedAt.toMillis() <= first.readTime.toMillis(),
  );
  assert.ok(first.createTime.isEqual(first.updateTime));
  console.log(
    'server acceptance minus createTime (ms)',
    acceptedAt.toMillis() - first.createTime.toMillis(),
  );
  assert.equal(first.get('hash'), hash);
  await call(payload);
  assert.ok(first.updateTime.isEqual((await ref.get()).updateTime));
  assert.equal((await access()).accepted, true);
  await assert.rejects(
    setDoc(doc(client, 'entitlements', uid), { uid, active: true, plan: 'premium' }),
    { code: 'permission-denied' },
  );
  const grant = { uid, active: true, plan: 'premium', expiresAt: Timestamp.fromMillis(100) };
  assert.equal(premium(grant, uid, 99), true);
  assert.equal(premium(grant, uid, 100), false);
  assert.equal(premium(grant, 'other', 99), false);
  console.log(
    'PASS one immutable receipt, server timestamp, concurrent retries, premium identity and expiry boundary',
  );
} finally {
  await terminate(client);
  await db.terminate();
}
