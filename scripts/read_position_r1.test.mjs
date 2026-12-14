import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { Timestamp, FieldPath, FieldValue } = require('firebase-admin/firestore');
const baseline = Boolean(process.env.R1_BASELINE_SOURCE);
const timestamp = (n) => Timestamp.fromMillis(n);
let state;
let latest;
let writes;
let outbox;
const match = { collection: () => chain };
const chain = {
  orderBy: (field) => ({ orderBy: () => ({ limit: () => field }) }),
  doc: () => 'state',
};
const db = {
  collection: () => ({ doc: () => match }),
  doc: (path) => path,
  runTransaction: (f) => f(tx),
};
const stateDoc = { get: (k) => state[k] };
const tx = {
  get: async (ref) =>
    ref === 'sentAt'
      ? { docs: [] }
      : ref === 'createdAt'
        ? { docs: [latest] }
        : ref === 'state'
          ? stateDoc
          : { exists: true, get: () => ['a', 'b'], data: () => ({ memberUids: ['a', 'b'] }) },
  getAll: async (...refs) => (refs.length === 2 ? [{}, {}] : [stateDoc, {}, {}, latest]),
  set: (_ref, value) => {
    writes++;
    Object.assign(state, value);
  },
};
const mocks = {
  './policy': { accepted: async () => true },
  './verifiedCaller': { verifiedCaller: async () => ({ uid: 'b' }) },
  './accountAccess': { accountsAvailable: async () => true },
  'firebase-functions/v2/https': { onCall: (_, f) => f },
  'firebase-functions/v2/firestore': { onDocumentCreated: (_, f) => f },
  'firebase-admin/firestore': { Timestamp, FieldPath, FieldValue, getFirestore: () => db },
  './notificationOutbox': { createNotificationOutboxRecord: async () => ++outbox === 1 },
};
function load(name) {
  const file = resolve(process.env.R1_BASELINE_SOURCE || '.', 'functions/src', name + '.ts');
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const out = {};
  new Function('require', 'exports', js)((id) => mocks[id], out);
  return out;
}
const { acknowledgeChat } = load('readPosition');
const { incrementUnreadForMessage } = load('unread');
function fixture(created, stored, prior, version) {
  latest = {
    id: 'm',
    ref: 'message',
    createTime: timestamp(created),
    data: () => ({ fromUid: 'a' }),
    get: (field) => (field === 'createdAt' ? timestamp(stored) : undefined),
  };
  state = {
    unreadCount: 1,
    lastReadAt: timestamp(prior),
    ...(version ? { readPositionVersion: 2, lastReadMessageId: 'a' } : {}),
  };
  writes = outbox = 0;
}
for (const [name, created, stored, expected] of [
  ['normal', 1100, 1100, 1],
  ['forged past', 1100, 900, baseline ? 0 : 1],
  ['delayed', 900, 900, 0],
  ['equal time later ID', 1000, 1000, 1],
]) {
  fixture(created, stored, 1000, true);
  await incrementUnreadForMessage({ params: { matchId: 'ab', messageId: 'm' }, data: latest });
  console.log(name, { writes, outbox });
  assert.equal(writes, expected);
  assert.equal(outbox, expected);
}
for (const prior of [1000, 999999]) {
  fixture(900, 900, prior, false);
  const accepted = await acknowledgeChat({ data: { matchId: 'ab', messageId: 'm' } });
  console.log('legacy migration', { prior, accepted, writes });
  assert.equal(accepted, !baseline);
  if (!baseline) {
    assert.equal(state.unreadCount, 0);
    assert.equal(state.readPositionVersion, 2);
    assert.equal(state.lastReadAt.toMillis(), 900);
  }
}
