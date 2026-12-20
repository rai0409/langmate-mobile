import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { localRuntime } from '../functions/lib/config/isolation.js';
import { discoverPage } from '../functions/lib/discovery.js';
import { acknowledgeChat } from '../functions/lib/readPosition.js';
import { incrementUnreadForMessage } from '../functions/lib/unread.js';

if (!localRuntime()) throw new Error('Synthetic pagination fixtures require local demo-langmate.');
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp, FieldPath } = require('firebase-admin/firestore');
initializeApp({ projectId: 'demo-langmate' });
const db = getFirestore();
const response = await fetch(
  'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo',
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }),
  },
);
assert.ok(response.ok);
const { idToken, localId: uid } = await response.json();
async function agree(owner) {
  const { version, hash } = require('./lib/policy');
  await require('./lib/safety').safetyOperation(db, owner, {
    kind: 'acceptPolicy',
    adult: true,
    agree: true,
    version,
    hash,
  });
}
await agree(uid);
await agree('partner');
const request = (data) => ({ data, auth: { uid }, rawRequest: { get: () => 'Bearer ' + idToken } });
const fixed = Timestamp.fromMillis(1000000);
async function seed(collection, count, make) {
  for (let offset = 0; offset < count; offset += 200) {
    const batch = db.batch();
    for (let i = offset; i < Math.min(offset + 200, count); i++) {
      const id = 'p' + String(i).padStart(4, '0');
      batch.create(collection.doc(id), make(i));
      if (collection.id === 'profiles') {
        const { receipt, version, hash } = require('./lib/policy');
        batch.create(receipt(db, id), {
          uid: id,
          version,
          hash,
          status: 'draft',
          adult: true,
          acceptedAt: Timestamp.now(),
        });
      }
    }
    await batch.commit();
  }
}
async function verify(name, total, size, load) {
  const ids = new Set();
  const start = performance.now();
  let cursor = null,
    queries = 0,
    maxPageSize = 0,
    returned = 0;
  do {
    const page = await load(cursor);
    queries++;
    returned += page.ids.length;
    maxPageSize = Math.max(maxPageSize, page.ids.length);
    for (const id of page.ids) ids.add(id);
    cursor = page.cursor;
    assert.ok(queries <= Math.ceil(total / size) + 3);
  } while (cursor);
  console.log(
    JSON.stringify({
      name,
      expected: total,
      returned,
      unique: ids.size,
      duplicates: returned - ids.size,
      missing: total - ids.size,
      pageRequests: queries,
      maxPageSize,
      elapsedMs: Math.round(performance.now() - start),
      rss: process.memoryUsage().rss,
    }),
  );
  assert.equal(ids.size, total);
  assert.equal(returned, total);
  assert.ok(maxPageSize <= size);
}

const profiles = db.collection('profiles');
const page = async (cursor) => {
  const result = await discoverPage.run(request({ cursor }));
  return { ids: result.profiles.map((p) => p.uid), cursor: result.cursor };
};
await verify('empty discovery', 0, 50, page);
await seed(profiles, 1000, () => ({ isDiscoverable: true, displayName: 'Synthetic' }));
await verify('discover', 1000, 50, page);
const skip = db.batch();
for (let i = 0; i < 50; i++)
  skip.create(db.doc('swipes/' + uid + '_p' + String(i).padStart(4, '0')), {
    fromUid: uid,
    action: 'skip',
  });
await skip.commit();
const excluded = await page(null);
assert.equal(excluded.ids.length, 0);
assert.ok(excluded.cursor);
assert.equal((await page(excluded.cursor)).ids.length, 50);
await assert.rejects(discoverPage.run(request({ cursor: { owner: 'other', id: 'p0001' } })));
const target = 'p0051';
const revalidate = async () =>
  (await discoverPage.run(request({ cursor: null, target }))).profiles.length;
assert.equal(await revalidate(), 1);
for (const ref of [
  db.doc('blocks/' + target + '_' + uid),
  db.doc('blocks/' + uid + '_' + target),
  db.doc('accountDeletionRequests/' + target),
  db.doc('swipes/' + uid + '_' + target),
]) {
  await ref.set({ status: 'processing' });
  assert.equal(await revalidate(), 0);
  await ref.delete();
}
console.log('PASS R1 targeted discovery after both block directions, deletion claim and decision');
const matches = db.collection('matches');
await seed(matches, 101, () => ({
  memberUids: [uid, 'partner'],
  createdAt: fixed,
  updatedAt: fixed,
}));
const outside = matches.doc('p0000').collection('memberStates').doc(uid);
await outside.set({ unreadCount: 7 });
const recent = await matches
  .where('memberUids', 'array-contains', uid)
  .orderBy('updatedAt', 'desc')
  .orderBy(FieldPath.documentId(), 'desc')
  .limit(50)
  .get();
assert.equal(recent.size, 50);
assert.ok(!recent.docs.some((s) => s.id === 'p0000'));
assert.equal((await outside.get()).get('unreadCount'), 7);
await outside.delete();
console.log('PASS R1 recent 50 of 101 exclude the only unread match');
const history = async (q, size, cursor) => {
  const snap = await (cursor ? q.startAfter(cursor) : q).limit(size).get();
  return {
    ids: snap.docs.map((d) => d.id),
    cursor: snap.size === size ? snap.docs[snap.size - 1] : null,
  };
};
await verify('matches', 101, 50, (cursor) =>
  history(
    matches.where('memberUids', 'array-contains', uid).orderBy(FieldPath.documentId()),
    50,
    cursor,
  ),
);
const messages = matches.doc('p0000').collection('messages');
await seed(messages, 1001, () => ({ fromUid: 'partner', text: 'Synthetic', createdAt: fixed }));
await verify('messages', 1001, 100, (cursor) =>
  history(
    messages.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc'),
    100,
    cursor,
  ),
);
const acknowledgereceiveraceStart = performance.now();
const msg = await messages.doc('p1000').get();
const event = { params: { matchId: 'p0000', messageId: msg.id }, data: msg };
const read = () => acknowledgeChat.run(request({ matchId: 'p0000', messageId: msg.id }));
await Promise.all([incrementUnreadForMessage.run(event), read(), read()]);
await incrementUnreadForMessage.run(event);
assert.equal(await acknowledgeChat.run(request({ matchId: 'p0000', messageId: 'p0001' })), false);
const delayed = await messages.doc('p0001').get();
await incrementUnreadForMessage.run({
  params: { matchId: 'p0000', messageId: delayed.id },
  data: delayed,
});
const state = await matches.doc('p0000').collection('memberStates').doc(uid).get();
assert.equal(state.get('unreadCount'), 0);
assert.equal(state.get('lastReadMessageId'), msg.id);
console.log('PASS acknowledged head, concurrent receipt, replay and stale read');

console.log(
  JSON.stringify({
    scenario: 'acknowledge-receive-race',
    elapsedMs: Math.round(performance.now() - acknowledgereceiveraceStart),
  }),
);
// Exercise the app repository with the authenticated Web SDK against the same Rules.
const { initializeApp: clientApp } = await import('firebase/app');
const { initializeAuth, connectAuthEmulator, signInAnonymously } = await import('firebase/auth');
const client = await import('firebase/firestore');
const { readFileSync } = await import('node:fs');
const { default: ts } = await import('typescript');
const app = clientApp({ apiKey: 'demo', projectId: 'demo-langmate' }, 'pagination-client');
const auth = initializeAuth(app);
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
const actor = (await signInAnonymously(auth)).user.uid;
await agree(actor);
const store = client.getFirestore(app);
client.connectFirestoreEmulator(store, '127.0.0.1', 8080);
const bridge = (owner) => ({
  callSafety: (uid, data) => {
    assert.equal(uid, owner);
    return require('./lib/safety').safetyOperation(db, uid, data);
  },
});
const modules = {
  './callSafety': bridge(actor),
  'firebase/firestore': client,
  './firestoreHelpers': { getConfiguredDb: () => store },
  '../config/unreadAuthority': { USE_SERVER_UNREAD_AUTHORITY: true },
  '../config/inputLimits': { MESSAGE_TEXT_MAX: 2000 },
  './memberStateRepository': {},
};
function repository(name, dependencies = modules) {
  const source = readFileSync(
    new URL('../src/repositories/' + name + '.ts', import.meta.url),
    'utf8',
  );
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  new Function('require', 'exports', code)((key) => dependencies[key], exports);
  return exports;
}
const { createSwipe } = repository('swipeRepository');
await Promise.all([
  createSwipe(actor, 'partner', 'connect'),
  createSwipe(actor, 'partner', 'connect'),
]);
await assert.rejects(createSwipe(actor, 'partner', 'skip'));
const pair = db.doc('matches/client-test');
await pair.set({ memberUids: [actor, 'partner'], updatedAt: fixed });
const { sendMessage, olderMessages } = repository('messageRepository');
await Promise.all([
  sendMessage(pair.id, actor, 'Synthetic', 'retry'),
  sendMessage(pair.id, actor, 'Synthetic', 'retry'),
]);
await assert.rejects(sendMessage(pair.id, actor, 'Different', 'retry'));
const stored = await pair.collection('messages').get();
assert.equal(stored.size, 1);
assert.equal(stored.docs[0].get('text'), 'Synthetic');
const summary = await pair.get();
assert.equal(summary.get('lastMessageId'), stored.docs[0].id);
assert.equal(summary.get('lastMessage'), stored.docs[0].get('text'));
for (const field of ['lastSentAt', 'updatedAt'])
  assert.ok(summary.get(field).isEqual(stored.docs[0].get('sentAt')));
console.log('R2-T03 atomic summary', stored.docs[0].id, stored.docs[0].get('sentAt').toMillis());
const future = pair.collection('messages').doc('old-future');
await future.create({
  fromUid: actor,
  text: 'Legacy',
  createdAt: Timestamp.fromDate(new Date('2099-01-01')),
});
const { listenMessages } = repository('messageRepository');
await new Promise((resolve, reject) => {
  const stop = listenMessages(
    pair.id,
    (rows, cached) => {
      if (cached) return;
      try {
        assert.deepEqual(
          rows.map((r) => r.id),
          ['old-future', 'retry'],
        );
        resolve();
      } catch (error) {
        reject(error);
      } finally {
        stop();
      }
    },
    reject,
  );
});
const canonical = stored.docs[0].get('sentAt');
const cross = await olderMessages(pair.id, {
  id: 'retry',
  createdAt: new client.Timestamp(canonical.seconds, canonical.nanoseconds),
  sentAt: true,
});
assert.deepEqual(
  cross.map((r) => r.id),
  ['old-future'],
);
const actorToken = await auth.currentUser.getIdToken();
const ackActor = (messageId) =>
  acknowledgeChat.run({
    data: { matchId: pair.id, messageId },
    auth: { uid: actor },
    rawRequest: { get: () => 'Bearer ' + actorToken },
  });
await pair
  .collection('memberStates')
  .doc(actor)
  .set({ lastReadAt: Timestamp.fromDate(new Date('2099-01-01')), unreadCount: 1 });
assert.equal(await ackActor('old-future'), false);
assert.equal(await ackActor('retry'), true);
assert.equal((await pair.collection('memberStates').doc(actor).get()).get('readCanonical'), true);
await future.delete();
const secondApp = clientApp({ apiKey: 'demo', projectId: 'demo-langmate' }, 'second-device');
const secondAuth = initializeAuth(secondApp);
connectAuthEmulator(secondAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
const secondUid = (await signInAnonymously(secondAuth)).user.uid;
await agree(secondUid);
const secondStore = client.getFirestore(secondApp);
client.connectFirestoreEmulator(secondStore, '127.0.0.1', 8080);
const other = repository('messageRepository', {
  ...modules,
  './callSafety': bridge(secondUid),
  './firestoreHelpers': { getConfiguredDb: () => secondStore },
});
const race = db.doc('matches/race');
await race.set({ memberUids: [actor, secondUid], updatedAt: fixed });
const concurrentsendStart = performance.now();
await Promise.all([
  sendMessage(race.id, actor, 'left', 'left'),
  other.sendMessage(race.id, secondUid, 'right', 'right'),
]);
console.log(
  JSON.stringify({
    scenario: 'concurrent-send',
    elapsedMs: Math.round(performance.now() - concurrentsendStart),
  }),
);
await client.terminate(secondStore);
const afterConcurrent = await race.get();
const concurrent = await Promise.all(
  ['left', 'right'].map((id) => race.collection('messages').doc(id).get()),
);
for (const row of concurrent)
  assert.ok(row.get('sentAt').valueOf() <= afterConcurrent.get('lastSentAt').valueOf());
const head = concurrent.find((row) => row.id === afterConcurrent.get('lastMessageId'));
assert.ok(head.get('sentAt').isEqual(afterConcurrent.get('lastSentAt')));
console.log('R2-T06 concurrent summary', head.id);
await race.delete();
const duplicatedeliveryStart = performance.now();
const delivery = { params: { matchId: pair.id, messageId: 'retry' }, data: stored.docs[0] };
await Promise.all([
  incrementUnreadForMessage.run(delivery),
  incrementUnreadForMessage.run(delivery),
]);
assert.equal((await pair.collection('memberStates').doc('partner').get()).get('unreadCount'), 1);
const outbox = await db.collection('notificationOutbox').where('matchId', '==', pair.id).get();
assert.equal(outbox.size, 1);
console.log(
  'R2-T07 one message, unread=1, outbox=1 after identical retries and duplicate deliveries',
);
console.log(
  JSON.stringify({
    scenario: 'duplicate-delivery',
    elapsedMs: Math.round(performance.now() - duplicatedeliveryStart),
  }),
);
const claim = db.doc('accountDeletionRequests/' + actor);
await claim.set({ status: 'processing' });
for (const id of ['retry', 'after-claim'])
  await assert.rejects(sendMessage(pair.id, actor, 'Synthetic', id), { code: 'permission-denied' });
await claim.delete();

console.log(
  'PASS R1 confirmed canonical head beats future legacy clock and history crosses format boundary',
);
await db.doc('blocks/partner_' + actor).create({ blockerUid: 'partner', blockedUid: actor });
for (const id of ['retry', 'after-block'])
  await assert.rejects(sendMessage(pair.id, actor, 'Synthetic', id), { code: 'permission-denied' });
console.log('R2-T08 new send and replay denied after claim and block');
await assert.rejects(createSwipe(actor, 'partner', 'connect'));
await assert.rejects(
  olderMessages('p0000', { id: 'p1000', createdAt: client.Timestamp.fromMillis(1000000) }),
);
const oldMatches = db.collection('matches');
await seed(oldMatches.doc('client-test').collection('messages'), 101, () => ({
  fromUid: actor,
  text: 'Synthetic',
  createdAt: fixed,
}));
await oldMatches.doc('legacy-test').set({ memberUids: [actor, 'partner'], createdAt: fixed });
const { matchHistoryPage } = repository('matchRepository');
let position = null;
const found = new Set();
do {
  const result = await matchHistoryPage(actor, position);
  result.matches.forEach((row) => found.add(row.matchId));
  position = result.cursor;
} while (position);
assert.deepEqual(found, new Set(['client-test', 'legacy-test']));
const historyRows = await olderMessages(pair.id, {
  id: 'p0100',
  createdAt: client.Timestamp.fromMillis(1000000),
});
assert.equal(historyRows.length, 100);
assert.equal(historyRows[0].id, 'p0000');
const networkMessage = client.doc(store, 'matches/' + pair.id + '/messages/retry');
await client.getDocFromServer(networkMessage);
const reconnectStart = performance.now();
await client.disableNetwork(store);
assert.equal((await client.getDocFromCache(networkMessage)).metadata.fromCache, true);
await assert.rejects(client.getDocFromServer(networkMessage));
await client.enableNetwork(store);
assert.equal((await client.getDocFromServer(networkMessage)).metadata.fromCache, false);
console.log(
  JSON.stringify({
    scenario: 'reconnect',
    elapsedMs: Math.round(performance.now() - reconnectStart),
  }),
);
console.log(
  'PASS legacy match lookup, actual history cursor, offline cache and server reconnection',
);
await assert.rejects(createSwipe(actor, actor, 'connect'));
const { createMatchForMutualConnect } = await import('../functions/lib/matchCreation.js');
const pairUids = ['simultaneous-a', 'simultaneous-b'];
for (const member of pairUids) await agree(member);
const directions = [pairUids, [...pairUids].reverse()];
const swipeRefs = await Promise.all(
  directions.map(async ([fromUid, toUid]) => {
    const ref = db.doc('swipes/' + fromUid + '_' + toUid);
    await ref.create({ fromUid, toUid, action: 'connect', createdAt: fixed });
    return ref.get();
  }),
);
await Promise.all(
  swipeRefs.map((after) =>
    createMatchForMutualConnect.run({ params: { swipeId: after.id }, data: { after } }),
  ),
);
const mutual = await db
  .collection('matches')
  .where('memberUids', 'array-contains', pairUids[0])
  .limit(2)
  .get();
assert.equal(mutual.size, 1);
assert.equal(mutual.docs[0].id, pairUids.join('_'));
assert.equal(
  (
    await db
      .collection('notificationOutbox')
      .where('matchId', '==', mutual.docs[0].id)
      .limit(1)
      .get()
  ).size,
  0,
);
console.log(
  'PASS simultaneous reciprocal operations, deterministic match, zero match-creation outbox and self swipe denial',
);
await client.terminate(store);
console.log(
  'PASS authenticated concurrent swipe and send retries, conflicting content, block and foreign history cursor',
);
