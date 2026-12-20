import { readFileSync } from 'node:fs';
import * as sdk from 'firebase/firestore';
import * as functions from 'firebase/functions';
import ts from 'typescript';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';
import { initializeApp, deleteApp } from 'firebase/app';
import { initializeAuth, connectAuthEmulator, signInAnonymously } from 'firebase/auth';
import { connectFunctionsEmulator, getFunctions, httpsCallable } from 'firebase/functions';
import {
  connectFirestoreEmulator,
  doc,
  getDocFromServer,
  getFirestore,
  setDoc,
  terminate,
} from 'firebase/firestore';
import { connectStorageEmulator, getStorage, getBytes, uploadBytes, ref } from 'firebase/storage';

const load = createRequire(new URL('../functions/package.json', import.meta.url));
assert.equal(load('./lib/config/isolation').localRuntime(), true);
assert.equal(process.env.PUSH_PROVIDER, 'fake');
const admin = load('firebase-admin/app');
const { Timestamp, getFirestore: adminDb } = load('firebase-admin/firestore');
const projectId = 'demo-langmate';
const server = admin.initializeApp({ projectId });
const db = adminDb(server);
const version = 'ja-2026-12-14-draft1';
const accept = {
  kind: 'acceptPolicy',
  agree: true,
  adult: true,
  version,
  hash: '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c',
};
const receipt = (uid) => db.doc('policyReceipts/' + uid + '/versions/' + version);
const denied = { code: 'functions/permission-denied' };
const clients = [];
after(async () => {
  for (const { client, app } of clients) {
    await terminate(client);
    await deleteApp(app);
  }
  await db.terminate();
  await admin.deleteApp(server);
});

async function member(accepted = true) {
  const app = initializeApp(
    { projectId, apiKey: 'demo', storageBucket: 'demo-langmate.appspot.com' },
    randomUUID(),
  );
  const auth = initializeAuth(app);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const fn = getFunctions(app, 'asia-northeast1');
  connectFunctionsEmulator(fn, '127.0.0.1', 5001);
  const client = getFirestore(app);
  connectFirestoreEmulator(client, '127.0.0.1', 8080);
  const storage = getStorage(app);
  connectStorageEmulator(storage, '127.0.0.1', 9199);
  clients.push({ client, app });
  const { uid } = (await signInAnonymously(auth)).user;
  const call = (name, data) => httpsCallable(fn, name)(data).then((result) => result.data);
  const safety = (data) => call('safety', { actor: uid, ...data });
  if (accepted) await safety(accept);
  return { uid, client, storage, call, safety, app, auth };
}

async function conversation(a, b) {
  const memberUids = [a.uid, b.uid].sort();
  const matchId = memberUids.join('_');
  const match = db.doc('matches/' + matchId);
  await match.create({ memberUids, matchId });
  return { match, matchId };
}
async function state(...refs) {
  return (await db.getAll(...refs)).map((d) => [d.ref.path, d.updateTime, d.data()]);
}

test('CONSENT-08 authenticated callables check both parties and registration', async () => {
  const a = await member(),
    b = await member();
  const { match, matchId } = await conversation(a, b);
  await db.doc('profiles/' + b.uid).create({ uid: b.uid, isDiscoverable: true });
  const discover = () => a.call('discoverPage', { cursor: null, target: b.uid });
  const acknowledge = () => a.call('acknowledgeChat', { matchId, messageId: 'received' });
  const message = { kind: 'message', matchId, messageId: 'reply', text: 'synthetic' };
  const swipe = { kind: 'swipe', target: b.uid, action: 'connect' };
  const config = {
    uid: a.uid,
    secret: randomBytes(32).toString('hex'),
    sequence: 1,
    token: 'ExpoPushToken[' + randomUUID() + ']',
    platform: 'ios',
    action: 'register',
  };
  const register = (patch) => a.call('updatePushRegistration', { ...config, ...patch });
  assert.equal((await discover()).profiles[0].uid, b.uid);
  const flag = match.collection('memberStates').doc(a.uid);
  await flag.create({ unreadCount: 1 });
  const reply = match.collection('messages').doc('reply');
  const sent = match.collection('messages').doc('received');
  // Withhold eligibility before the incoming event. It cannot enqueue a notification.
  const saved = (await receipt(b.uid).get()).data();
  await receipt(b.uid).update({ adult: false });
  await sent.create({ fromUid: b.uid, text: 'history', sentAt: Timestamp.now() });
  const refs = [
    match,
    reply,
    flag,
    db.doc('swipes/' + a.uid + '_' + b.uid),
    db.doc('notificationOutbox/message_received:' + matchId + ':reply:' + b.uid),
  ];
  const before = await state(...refs);
  assert.deepEqual((await discover()).profiles, []);
  for (const op of [swipe, { ...swipe, action: 'skip' }, message])
    await assert.rejects(a.safety(op), denied);
  await assert.rejects(acknowledge(), denied);
  assert.deepEqual(await state(...refs), before);
  assert.equal((await db.collection('usageLimits').where('uid', '==', a.uid).get()).size, 0);
  await receipt(b.uid).set(saved);
  assert.equal(await acknowledge(), true);
  assert.equal((await flag.get()).get('unreadCount'), 0);
  assert.equal(await a.safety(swipe), true);
  assert.equal(await a.safety(message), true);
  assert.equal((await reply.get()).get('fromUid'), a.uid);
  assert.equal((await match.get()).get('lastMessageId'), 'reply');
  assert.equal((await db.collection('usageLimits').where('uid', '==', a.uid).get()).size, 2);
  assert.equal((await register({})).status, 'registered');
  const token = (await db.collection('users/' + a.uid + '/pushTokens').get()).docs[0];
  await receipt(a.uid).delete();
  await assert.rejects(discover(), denied);
  await assert.rejects(register({ sequence: 2 }), denied);
  assert.ok(token.updateTime.isEqual((await token.ref.get()).updateTime));
  assert.equal((await register({ sequence: 2, action: 'disable' })).status, 'disabled');
  assert.equal((await token.ref.get()).get('enabled'), false);
});

test('CONSENT-09 Firestore and Storage Rules enforce current receipts', async () => {
  const a = await member(),
    b = await member();
  const { match, matchId } = await conversation(a, b);
  await db.doc('profiles/' + b.uid).create({ uid: b.uid, isDiscoverable: true });
  const photo = 'profilePhotos/' + b.uid + '/avatar.jpg';
  await uploadBytes(ref(b.storage, photo), new Uint8Array([1]), { contentType: 'image/jpeg' });
  const getPhoto = () => getBytes(ref(a.storage, photo));
  const profile = () => getDocFromServer(doc(a.client, 'profiles', b.uid));
  const history = match.collection('messages').doc('history');
  await history.create({ fromUid: b.uid, text: 'old', sentAt: Timestamp.now() });
  const read = () => getDocFromServer(doc(a.client, history.path));
  const reject = { code: 'permission-denied' };
  for (const [path, value] of [
    [receipt(a.uid).path, { adult: true }],
    ['swipes/' + a.uid + '_' + b.uid, { fromUid: a.uid, toUid: b.uid, action: 'connect' }],
    [match.path, { memberUids: [a.uid, b.uid] }],
    [match.path + '/messages/new', { fromUid: a.uid, text: 'direct' }],
    [match.path + '/memberStates/' + a.uid, { unreadCount: 0 }],
    ['notificationOutbox/' + matchId, { status: 'pending' }],
    ['users/' + a.uid + '/pushTokens/direct', { enabled: true }],
  ])
    await assert.rejects(setDoc(doc(a.client, path), value), reject);
  for (const uid of [a.uid, b.uid]) {
    assert.equal((await profile()).data().uid, b.uid);
    assert.equal((await getPhoto()).byteLength, 1);
    const record = receipt(uid);
    const saved = (await record.get()).data();
    for (const patch of [
      null,
      { adult: false },
      { adult: 1 },
      { uid: 'unrelated' },
      { version: 'old' },
      { hash: 'old' },
      { status: 'revoked' },
      { acceptedAt: 1 },
      { acceptedAt: Timestamp.fromMillis(0) },
      { acceptedAt: Timestamp.fromMillis(4102444800000) },
    ]) {
      if (patch) await record.set({ ...saved, ...patch });
      else await record.delete();
      await assert.rejects(profile(), reject);
      await assert.rejects(getPhoto(), { code: 'storage/unauthorized' });
    }
    if (uid === b.uid) assert.equal((await read()).data().text, 'old');
    else await assert.rejects(read(), reject);
    await record.set(saved);
  }
});

test('CONSENT-10 report, block, appeal, deletion and acceptance stay open', async () => {
  const a = await member(false),
    b = await member(false);
  const { match, matchId } = await conversation(a, b);
  const evidence = match.collection('messages').doc('old');
  await evidence.create({ fromUid: b.uid, text: 'evidence' });
  const before = await state(evidence, match);
  const block = 'blocks/' + a.uid + '_' + b.uid;
  await setDoc(doc(a.client, block), { blockerUid: a.uid, blockedUid: b.uid });
  assert.equal((await db.doc(block).get()).get('blockedUid'), b.uid);
  const report = await a.safety({
    kind: 'report',
    reason: 'spam',
    operationId: 'safe',
    target: b.uid,
    matchId,
    messageId: 'old',
  });
  assert.equal((await db.doc('reports/' + report.caseId).get()).get('evidence.verified'), true);
  const status = db.doc('userModerationStatus/' + a.uid);
  await status.create({
    uid: a.uid,
    action: 'restrict',
    generation: 1,
    effectiveAt: Timestamp.fromMillis(1),
    revoked: false,
    until: null,
    decider: 'synthetic',
    caseId: 'prior',
  });
  const appeal = await a.safety({
    kind: 'appeal',
    generation: 1,
    operationId: 'review',
    text: 'review',
  });
  assert.equal(
    (await db.doc('moderationAppeals/' + appeal.caseId).get()).get('state'),
    'submitted',
  );
  assert.equal((await a.call('requestAccountDeletion', { uid: a.uid, generation: null })).ok, true);
  const deletion = db.doc('accountDeletionRequests/' + a.uid);
  const generation = (await deletion.get()).get('requestGeneration');
  assert.equal((await a.call('cancelAccountDeletion', { uid: a.uid, generation })).ok, true);
  assert.equal((await deletion.get()).get('status'), 'cancelled');
  assert.equal((await a.safety({ kind: 'access' })).accepted, false);
  await a.safety(accept);
  assert.equal((await a.safety({ kind: 'access' })).accepted, true);
  assert.equal((await status.get()).get('revoked'), false);
  assert.deepEqual(await state(evidence, match), before);
});

test('CONSENT-12 access after acceptance with a pre-existing Firestore watch', async (t) => {
  const a = await member(false);
  const modules = {
    'firebase/functions': functions,
    'firebase/firestore': sdk,
    '../firebase/config': { auth: a.auth, firebaseApp: a.app, db: a.client },
  };
  function source(file) {
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const out = {};
    new Function('require', 'exports', js)((id) => {
      assert.ok(Object.hasOwn(modules, id), id);
      return modules[id];
    }, out);
    return out;
  }
  modules['../utils/retryLimit'] = source('src/utils/retryLimit.ts');
  const { callSafety } = source('src/repositories/callSafety.ts');
  const watch = Promise.withResolvers();
  const stop = sdk.onSnapshot(
    doc(a.client, 'accountDeletionRequests', a.uid),
    { includeMetadataChanges: true },
    (s) => {
      if (!s.metadata.fromCache) watch.resolve();
    },
    watch.reject,
  );
  t.after(stop);
  await watch.promise;
  const profile = doc(a.client, 'profiles', a.uid);
  await assert.rejects(getDocFromServer(profile), { code: 'permission-denied' });
  assert.equal((await a.safety({ kind: 'access' })).accepted, false);
  assert.equal((await callSafety(a.uid, accept)).version, version);
  assert.equal((await a.safety({ kind: 'access' })).accepted, true);
  const seen = await getDocFromServer(profile).catch((e) => e.code);
  assert.notEqual(seen, 'permission-denied', 'fresh access must see the missing profile');
  assert.equal(seen.exists(), false);
  const ack = await receipt(a.uid).get();
  await callSafety(a.uid, accept);
  assert.ok(ack.updateTime.isEqual((await receipt(a.uid).get()).updateTime));
});
