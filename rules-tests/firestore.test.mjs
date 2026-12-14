// Firebase Emulator rules-unit tests for firestore.rules.
// Run via:  npm run test:rules
// (firebase emulators:exec sets FIRESTORE_EMULATOR_HOST automatically.)
import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  disableNetwork,
  enableNetwork,
  getDocFromServer,
  runTransaction,
  setDoc,
  updateDoc,
  deleteDoc,
  addDoc,
  increment,
  serverTimestamp,
  collection,
  getDocs,
  writeBatch,
} from 'firebase/firestore';

const ALICE = 'alice';
const BOB = 'bob';
const CAROL = 'carol';

if (
  process.env.PAIRCHI_ENV !== 'development' ||
  process.env.GCLOUD_PROJECT !== 'demo-pairchi-firestore-rules' ||
  process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8080'
)
  throw new Error('Rules fixtures require the dedicated local test project.');
const testEnv = await initializeTestEnvironment({
  projectId: 'demo-pairchi-firestore-rules',
  firestore: { host: '127.0.0.1', port: 8080, rules: readFileSync('firestore.rules', 'utf8') },
});

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, kind, promise) {
  try {
    await (kind === 'allow' ? assertSucceeds(promise) : assertFails(promise));
    passed += 1;
    console.log(`  PASS  [${kind}] ${name}`);
  } catch (e) {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL  [${kind}] ${name} -> ${e.message ?? e}`);
  }
}

const aliceDb = () => testEnv.authenticatedContext(ALICE).firestore();
const bobDb = () => testEnv.authenticatedContext(BOB).firestore();
const carolDb = () => testEnv.authenticatedContext(CAROL).firestore();
const anonDb = () => testEnv.unauthenticatedContext().firestore();

const profile = (uid, isDiscoverable) => ({
  uid,
  displayName: uid,
  nativeLang: 'ja',
  targetLang: 'en',
  level: 'intermediate',
  learningGoal: 'daily_conversation',
  interests: [],
  availableTimes: [],
  bio: 'hi',
  isDiscoverable,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const policyVersion = 'ja-2026-12-14-draft1';
const record = (uid) => ({
  uid,
  adult: true,
  version: policyVersion,
  status: 'draft',
  hash: '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c',
  acceptedAt: new Date(),
});
const receipt = (db, uid) => doc(db, 'policyReceipts', uid, 'versions', policyVersion);
async function resetEligibleUsers() {
  await testEnv.clearFirestore();
  await seed((db) =>
    Promise.all([ALICE, BOB, CAROL].map((uid) => setDoc(receipt(db, uid), record(uid)))),
  );
}
async function seed(fn) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => fn(ctx.firestore()));
}

// =========================================================
// profiles
// =========================================================
console.log('profiles:');
await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'profiles', BOB), profile(BOB, true)); // discoverable
  await setDoc(doc(db, 'profiles', CAROL), profile(CAROL, false)); // not discoverable
});
await check(
  'owner can create own profile',
  'allow',
  setDoc(doc(aliceDb(), 'profiles', ALICE), profile(ALICE, true)),
);
await check(
  'owner cannot create profile for another uid',
  'deny',
  setDoc(doc(aliceDb(), 'profiles', BOB), profile(BOB, true)),
);
await check(
  'uid field must match doc id',
  'deny',
  setDoc(doc(aliceDb(), 'profiles', ALICE), profile(BOB, true)),
);
await check(
  'profile displayName allows 80 characters',
  'allow',
  setDoc(doc(aliceDb(), 'profiles', ALICE), {
    ...profile(ALICE, true),
    displayName: 'a'.repeat(80),
  }),
);
await check(
  'profile displayName rejects more than 80 characters',
  'deny',
  setDoc(doc(aliceDb(), 'profiles', ALICE), {
    ...profile(ALICE, true),
    displayName: 'a'.repeat(81),
  }),
);
await check(
  'profile bio rejects more than 1000 characters',
  'deny',
  setDoc(doc(aliceDb(), 'profiles', ALICE), { ...profile(ALICE, true), bio: 'a'.repeat(1001) }),
);
await check(
  'profile interests rejects more than 10 entries',
  'deny',
  setDoc(doc(aliceDb(), 'profiles', ALICE), {
    ...profile(ALICE, true),
    interests: Array(11).fill('interest'),
  }),
);
await check(
  'profile language lists reject counts above their limits',
  'deny',
  setDoc(doc(aliceDb(), 'profiles', ALICE), {
    ...profile(ALICE, true),
    nativeLangs: ['ja', 'en', 'ko'],
    targetLangs: ['en'],
  }),
);
await check(
  'profile rejects unknown fields',
  'deny',
  setDoc(doc(aliceDb(), 'profiles', ALICE), { ...profile(ALICE, true), unexpected: true }),
);
await check(
  'authed user can read discoverable profile',
  'allow',
  getDoc(doc(aliceDb(), 'profiles', BOB)),
);
await check(
  'authed user cannot read non-discoverable other profile',
  'deny',
  getDoc(doc(aliceDb(), 'profiles', CAROL)),
);
await check(
  'owner can read own non-discoverable profile',
  'allow',
  getDoc(doc(carolDb(), 'profiles', CAROL)),
);
await check('unauthenticated cannot read profile', 'deny', getDoc(doc(anonDb(), 'profiles', BOB)));

// =========================================================
// swipes
// =========================================================
console.log('swipes:');
await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'swipes', `${ALICE}_${BOB}`), {
    fromUid: ALICE,
    toUid: BOB,
    action: 'connect',
    createdAt: new Date(),
  });
});
await check(
  'Direct write denied / user can create own outgoing connect swipe',
  'deny',
  setDoc(doc(aliceDb(), 'swipes', `${ALICE}_${CAROL}`), {
    fromUid: ALICE,
    toUid: CAROL,
    action: 'connect',
    createdAt: new Date(),
  }),
);
await check(
  'user cannot create swipe with fromUid != auth uid',
  'deny',
  setDoc(doc(aliceDb(), 'swipes', `${BOB}_${CAROL}`), {
    fromUid: BOB,
    toUid: CAROL,
    action: 'connect',
    createdAt: new Date(),
  }),
);
await check(
  'swipe id must equal fromUid_toUid',
  'deny',
  setDoc(doc(aliceDb(), 'swipes', 'wrong-id'), {
    fromUid: ALICE,
    toUid: BOB,
    action: 'connect',
    createdAt: new Date(),
  }),
);
await check(
  'swipe action must be connect/skip',
  'deny',
  setDoc(doc(aliceDb(), 'swipes', `${ALICE}_${BOB}`), {
    fromUid: ALICE,
    toUid: BOB,
    action: 'love',
    createdAt: new Date(),
  }),
);
await check(
  'swipe rejects unknown fields',
  'deny',
  setDoc(doc(aliceDb(), 'swipes', `${ALICE}_${CAROL}`), {
    fromUid: ALICE,
    toUid: CAROL,
    action: 'connect',
    createdAt: new Date(),
    unexpected: true,
  }),
);
await check(
  'target can read incoming swipe (mutual-match check)',
  'allow',
  getDoc(doc(bobDb(), 'swipes', `${ALICE}_${BOB}`)),
);
await check(
  'unrelated user cannot read a swipe',
  'deny',
  getDoc(doc(carolDb(), 'swipes', `${ALICE}_${BOB}`)),
);
// Reproduces the Prompt010 Connect bug: the mutual-match check reads the
// INCOMING swipe before the other side has swiped, i.e. a get on a doc that
// does not exist. Must be allowed (returns "not found", leaks nothing).
await check(
  'user can get a non-existent incoming swipe (Connect mutual-match check)',
  'allow',
  getDoc(doc(aliceDb(), 'swipes', `${CAROL}_${ALICE}`)),
);

// =========================================================
// matches
// =========================================================
console.log('matches:');
await resetEligibleUsers();
const M1 = `${ALICE}_${BOB}`;
await seed(async (db) => {
  await setDoc(doc(db, 'matches', M1), {
    matchId: M1,
    memberUids: [ALICE, BOB],
    createdAt: new Date(),
  });
});
await check('member can read match', 'allow', getDoc(doc(aliceDb(), 'matches', M1)));
await check('non-member cannot read match', 'deny', getDoc(doc(carolDb(), 'matches', M1)));
// The Connect flow may wait on matches/{matchId} before the Function creates
// it. This get returns "not found" without exposing an existing match.
await check(
  'user can get an expected match before it exists',
  'allow',
  getDoc(doc(aliceDb(), 'matches', `${ALICE}_${CAROL}`)),
);
for (const time of [new Date(1000), new Date('2099-01-01')]) {
  await check(
    'R1 legacy createdAt refused ' + time.toISOString(),
    'deny',
    addDoc(collection(aliceDb(), 'matches', M1, 'messages'), {
      fromUid: ALICE,
      text: 'fixture',
      createdAt: time,
    }),
  );
  await check(
    'R1 message must use server time ' + time.toISOString(),
    'deny',
    addDoc(collection(aliceDb(), 'matches', M1, 'messages'), {
      fromUid: ALICE,
      text: 'fixture',
      sentAt: time,
    }),
  );
  await check(
    'R1 summary must use server time ' + time.toISOString(),
    'deny',
    updateDoc(doc(aliceDb(), 'matches', M1), { lastSentAt: time, updatedAt: time }),
  );
}
await check(
  'member cannot independently update lastMessage/lastSentAt',
  'deny',
  updateDoc(doc(aliceDb(), 'matches', M1), {
    lastMessage: 'hi',
    lastSentAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }),
);
await check(
  'member cannot change memberUids',
  'deny',
  updateDoc(doc(aliceDb(), 'matches', M1), { memberUids: [ALICE, CAROL] }),
);
await check(
  'authenticated user cannot create a match directly from the client',
  'deny',
  setDoc(doc(aliceDb(), 'matches', `${ALICE}_${CAROL}`), {
    matchId: `${ALICE}_${CAROL}`,
    memberUids: [ALICE, CAROL],
    createdAt: serverTimestamp(),
  }),
);
await check(
  'non-member cannot create a match',
  'deny',
  setDoc(doc(carolDb(), 'matches', `${ALICE}_${BOB}_x`), {
    matchId: 'x',
    memberUids: [ALICE, BOB],
    createdAt: serverTimestamp(),
  }),
);
await check('client cannot delete a match', 'deny', deleteDoc(doc(aliceDb(), 'matches', M1)));

// =========================================================
// messages (subcollection of matches/M1, members alice+bob)
// =========================================================
console.log('messages:');
await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'matches', M1), {
    matchId: M1,
    memberUids: [ALICE, BOB],
    createdAt: serverTimestamp(),
  });
  await setDoc(doc(db, 'matches', M1, 'messages', 'seed1'), {
    fromUid: ALICE,
    text: 'seeded',
    sentAt: serverTimestamp(),
  });
});
await check(
  'member cannot independently create message with fromUid == auth.uid',
  'deny',
  addDoc(collection(aliceDb(), 'matches', M1, 'messages'), {
    fromUid: ALICE,
    text: 'hello',
    sentAt: serverTimestamp(),
  }),
);
await check(
  'member cannot create message with fromUid != auth.uid',
  'deny',
  addDoc(collection(aliceDb(), 'matches', M1, 'messages'), {
    fromUid: BOB,
    text: 'spoof',
    sentAt: serverTimestamp(),
  }),
);
await check(
  'message text must be non-empty',
  'deny',
  addDoc(collection(aliceDb(), 'matches', M1, 'messages'), {
    fromUid: ALICE,
    text: '',
    sentAt: serverTimestamp(),
  }),
);
for (const [label, body, expected] of [
  ['direct write denied at 2000 characters', { text: 'a'.repeat(2000) }, 'deny'],
  ['message rejects more than 2000 characters', { text: 'a'.repeat(2001) }, 'deny'],
  ['message rejects unknown fields', { text: 'hello', unexpected: true }, 'deny'],
]) {
  const db = aliceDb();
  const message = doc(collection(db, 'matches', M1, 'messages'));
  const batch = writeBatch(db);
  batch.set(message, { fromUid: ALICE, sentAt: serverTimestamp(), ...body });
  batch.update(doc(db, 'matches', M1), {
    lastMessageId: message.id,
    lastMessage: body.text,
    lastSentAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await check(label, expected, batch.commit());
}
await check(
  'member can read messages',
  'allow',
  getDocs(collection(bobDb(), 'matches', M1, 'messages')),
);
await check(
  'non-member cannot read messages',
  'deny',
  getDocs(collection(carolDb(), 'matches', M1, 'messages')),
);
{
  const db = aliceDb();
  const batch = writeBatch(db);
  const newMessage = doc(collection(db, 'matches', M1, 'messages'));
  batch.set(newMessage, {
    fromUid: ALICE,
    text: 'batched hello',
    sentAt: serverTimestamp(),
  });
  batch.set(
    doc(db, 'matches', M1),
    {
      lastMessage: 'batched hello',
      lastMessageId: newMessage.id,
      lastSentAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    },
    { merge: true },
  );
  await check('member cannot directly batch message and match preview', 'deny', batch.commit());
}
for (const fault of ['id', 'text', 'sender', 'time', 'two messages']) {
  const db = aliceDb();
  const batch = writeBatch(db);
  const messages = collection(db, 'matches', M1, 'messages');
  const message = doc(messages);
  const body = {
    fromUid: fault === 'sender' ? BOB : ALICE,
    text: 'test',
    sentAt: serverTimestamp(),
  };
  batch.set(message, body);
  if (fault === 'two messages') batch.set(doc(messages), body);
  batch.update(doc(db, 'matches', M1), {
    lastMessageId: fault === 'id' ? 'different' : message.id,
    lastMessage: fault === 'text' ? 'different' : body.text,
    lastSentAt: fault === 'time' ? new Date(0) : serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await check('R2 atomic summary rejects ' + fault, 'deny', batch.commit());
}

{
  const db = aliceDb();
  const batch = writeBatch(db);
  const newMessage = doc(collection(db, 'matches', M1, 'messages'));
  batch.set(newMessage, {
    fromUid: ALICE,
    text: 'batched hello',
    sentAt: serverTimestamp(),
  });
  batch.set(
    doc(db, 'matches', M1),
    {
      lastMessage: 'batched hello',
      lastMessageId: newMessage.id,
      lastSentAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    },
    { merge: true },
  );
  batch.set(
    doc(db, 'matches', M1, 'memberStates', BOB),
    {
      unreadCount: increment(1),
      updatedAt: new Date(),
    },
    { merge: true },
  );
  await check(
    'member cannot batch message, match preview, and recipient unread',
    'deny',
    batch.commit(),
  );
}

// =========================================================
// block enforcement for Connect, chat writes, and summaries
// =========================================================
console.log('block enforcement:');
await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'matches', M1), {
    matchId: M1,
    memberUids: [ALICE, BOB],
    createdAt: serverTimestamp(),
  });
});
await check(
  'Direct write denied / unblocked user can create connect swipe',
  'deny',
  setDoc(doc(aliceDb(), 'swipes', `${ALICE}_${BOB}`), {
    fromUid: ALICE,
    toUid: BOB,
    action: 'connect',
    createdAt: serverTimestamp(),
  }),
);
await check(
  'unblocked recipient cannot independently create message',
  'deny',
  addDoc(collection(bobDb(), 'matches', M1, 'messages'), {
    fromUid: BOB,
    text: 'hello from bob',
    sentAt: serverTimestamp(),
  }),
);
await check(
  'unblocked recipient cannot independently update match summary',
  'deny',
  updateDoc(doc(bobDb(), 'matches', M1), {
    lastMessage: 'hello from bob',
    lastSentAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }),
);

await seed(async (db) => {
  await setDoc(doc(db, 'blocks', `${ALICE}_${BOB}`), {
    blockerUid: ALICE,
    blockedUid: BOB,
    createdAt: serverTimestamp(),
  });
});
for (const [name, db, fromUid, toUid] of [
  ['blocker', aliceDb(), ALICE, BOB],
  ['blocked user', bobDb(), BOB, ALICE],
]) {
  await check(
    `A-to-B block denies ${name} connect`,
    'deny',
    setDoc(doc(db, 'swipes', `${fromUid}_${toUid}`), {
      fromUid,
      toUid,
      action: 'connect',
      createdAt: serverTimestamp(),
    }),
  );
  await check(
    `A-to-B block denies ${name} message`,
    'deny',
    addDoc(collection(db, 'matches', M1, 'messages'), {
      fromUid,
      text: 'blocked message',
      sentAt: serverTimestamp(),
    }),
  );
  await check(
    `A-to-B block denies ${name} match summary`,
    'deny',
    updateDoc(doc(db, 'matches', M1), {
      lastMessage: 'blocked',
      lastSentAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }),
  );
}
{
  const db = aliceDb();
  const messageRef = doc(collection(db, 'matches', M1, 'messages'));
  const batch = writeBatch(db);
  batch.set(messageRef, { fromUid: ALICE, text: 'blocked batch', sentAt: serverTimestamp() });
  batch.set(
    doc(db, 'matches', M1),
    {
      lastMessage: 'blocked batch',
      lastMessageId: messageRef.id,
      lastSentAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    },
    { merge: true },
  );
  await check('A-to-B block denies message and summary batch', 'deny', batch.commit());
  await check(
    'denied blocked batch leaves no partial message',
    'allow',
    getDoc(messageRef).then((snapshot) => {
      if (snapshot.exists()) throw new Error('blocked batch left a message behind');
    }),
  );
}
await check(
  'Direct write denied / A-to-B block still allows skip',
  'deny',
  setDoc(doc(aliceDb(), 'swipes', `${ALICE}_${CAROL}`), {
    fromUid: ALICE,
    toUid: CAROL,
    action: 'skip',
    createdAt: serverTimestamp(),
  }),
);
await check(
  'A-to-B block keeps existing match readable',
  'allow',
  getDoc(doc(aliceDb(), 'matches', M1)),
);
await check(
  'A-to-B block keeps existing messages readable',
  'allow',
  getDocs(collection(bobDb(), 'matches', M1, 'messages')),
);

await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'matches', M1), {
    matchId: M1,
    memberUids: [ALICE, BOB],
    createdAt: serverTimestamp(),
  });
  await setDoc(doc(db, 'blocks', `${BOB}_${ALICE}`), {
    blockerUid: BOB,
    blockedUid: ALICE,
    createdAt: serverTimestamp(),
  });
});
for (const [name, db, fromUid, toUid] of [
  ['A', aliceDb(), ALICE, BOB],
  ['B', bobDb(), BOB, ALICE],
]) {
  await check(
    `B-to-A block denies ${name} connect`,
    'deny',
    setDoc(doc(db, 'swipes', `${fromUid}_${toUid}`), {
      fromUid,
      toUid,
      action: 'connect',
      createdAt: serverTimestamp(),
    }),
  );
  await check(
    `B-to-A block denies ${name} message`,
    'deny',
    addDoc(collection(db, 'matches', M1, 'messages'), {
      fromUid,
      text: 'blocked reverse message',
      sentAt: serverTimestamp(),
    }),
  );
  await check(
    `B-to-A block denies ${name} match summary`,
    'deny',
    updateDoc(doc(db, 'matches', M1), {
      lastMessage: 'blocked reverse',
      lastSentAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }),
  );
}

// =========================================================
// memberStates (subcollection of matches/M1, members alice+bob)
// =========================================================
console.log('memberStates:');
await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'matches', M1), {
    matchId: M1,
    memberUids: [ALICE, BOB],
    createdAt: new Date(),
  });
  await setDoc(doc(db, 'matches', M1, 'memberStates', BOB), {
    unreadCount: 1,
    updatedAt: new Date(),
  });
});
await check(
  'member can read own memberState',
  'allow',
  getDoc(doc(bobDb(), 'matches', M1, 'memberStates', BOB)),
);
await check(
  'member cannot read another memberState',
  'deny',
  getDoc(doc(aliceDb(), 'matches', M1, 'memberStates', BOB)),
);
await check(
  'non-member cannot read memberState',
  'deny',
  getDoc(doc(carolDb(), 'matches', M1, 'memberStates', BOB)),
);
await check(
  'member cannot directly mark own match read',
  'deny',
  setDoc(
    doc(bobDb(), 'matches', M1, 'memberStates', BOB),
    {
      unreadCount: 0,
      lastReadAt: new Date(),
      updatedAt: new Date(),
    },
    { merge: true },
  ),
);
await check(
  'member cannot initialize server-managed unread',
  'deny',
  setDoc(
    doc(aliceDb(), 'matches', M1, 'memberStates', ALICE),
    {
      unreadCount: 0,
      muted: false,
      updatedAt: new Date(),
    },
    { merge: true },
  ),
);
await check(
  'R1 owner creates mute setting',
  'allow',
  setDoc(doc(aliceDb(), 'matches', M1, 'memberStates', ALICE), { muted: true }),
);
await seed((db) =>
  setDoc(doc(db, 'matches', M1, 'memberStates', BOB), {
    readPositionVersion: 2,
    lastReadMessageId: 'm',
    unreadCount: 0,
  }),
);
await check(
  'R1 migrated state rejects old read',
  'deny',
  updateDoc(doc(bobDb(), 'matches', M1, 'memberStates', BOB), {
    lastReadAt: new Date(),
    unreadCount: 0,
  }),
);
await check(
  'R1 migrated state accepts mute only',
  'allow',
  updateDoc(doc(bobDb(), 'matches', M1, 'memberStates', BOB), { muted: true }),
);
await check(
  'sender match member cannot write recipient unread',
  'deny',
  setDoc(
    doc(aliceDb(), 'matches', M1, 'memberStates', BOB),
    {
      unreadCount: 2,
      updatedAt: new Date(),
    },
    { merge: true },
  ),
);
await check(
  'sender cannot update recipient lastReadAt',
  'deny',
  updateDoc(doc(aliceDb(), 'matches', M1, 'memberStates', BOB), {
    lastReadAt: new Date(),
  }),
);
await check(
  'non-member cannot write memberState',
  'deny',
  setDoc(
    doc(carolDb(), 'matches', M1, 'memberStates', BOB),
    {
      unreadCount: 3,
      updatedAt: new Date(),
    },
    { merge: true },
  ),
);

// =========================================================
// entitlements
// =========================================================
console.log('entitlements:');
await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'entitlements', ALICE), {
    plan: 'premium',
    active: true,
    updatedAt: new Date(),
  });
});
await check(
  'user can read own entitlement',
  'allow',
  getDoc(doc(aliceDb(), 'entitlements', ALICE)),
);
await check(
  'user cannot read another entitlement',
  'deny',
  getDoc(doc(bobDb(), 'entitlements', ALICE)),
);
await check(
  'client cannot write entitlement',
  'deny',
  setDoc(doc(aliceDb(), 'entitlements', ALICE), {
    plan: 'premium',
    active: true,
    updatedAt: new Date(),
  }),
);

// =========================================================
// blocks
// =========================================================
console.log('blocks:');
await resetEligibleUsers();
const BLOCK_ID = `${ALICE}_${BOB}`;
await seed(async (db) => {
  await setDoc(doc(db, 'blocks', BLOCK_ID), {
    blockerUid: ALICE,
    blockedUid: BOB,
    createdAt: new Date(),
  });
});
await check(
  'blocker can create own block',
  'allow',
  setDoc(doc(aliceDb(), 'blocks', `${ALICE}_${CAROL}`), {
    blockerUid: ALICE,
    blockedUid: CAROL,
    createdAt: new Date(),
  }),
);
await check(
  'cannot create block with blockerUid != auth uid',
  'deny',
  setDoc(doc(bobDb(), 'blocks', `${ALICE}_${CAROL}`), {
    blockerUid: ALICE,
    blockedUid: CAROL,
    createdAt: new Date(),
  }),
);
await check('blocker can read own block', 'allow', getDoc(doc(aliceDb(), 'blocks', BLOCK_ID)));
await check('blocked user can read the block', 'allow', getDoc(doc(bobDb(), 'blocks', BLOCK_ID)));
await check('unrelated user cannot read block', 'deny', getDoc(doc(carolDb(), 'blocks', BLOCK_ID)));
await check(
  'blocker can re-block the same pair',
  'allow',
  updateDoc(doc(aliceDb(), 'blocks', BLOCK_ID), { createdAt: new Date() }),
);
await check(
  'block document cannot change blocked uid',
  'deny',
  updateDoc(doc(aliceDb(), 'blocks', BLOCK_ID), { blockedUid: CAROL }),
);
await check(
  'block document cannot change blocker uid',
  'deny',
  updateDoc(doc(aliceDb(), 'blocks', BLOCK_ID), { blockerUid: BOB }),
);

// =========================================================
// reports
// =========================================================
console.log('reports:');
await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'reports', 'seed1'), {
    reporterUid: ALICE,
    reportedUid: BOB,
    reason: 'spam',
    createdAt: new Date(),
  });
});
await check(
  'Direct write denied / reporter can create report',
  'deny',
  addDoc(collection(aliceDb(), 'reports'), {
    reporterUid: ALICE,
    reportedUid: BOB,
    reason: 'spam',
    createdAt: new Date(),
  }),
);
await check(
  'reporter cannot spoof reporterUid',
  'deny',
  addDoc(collection(aliceDb(), 'reports'), {
    reporterUid: BOB,
    reportedUid: CAROL,
    reason: 'spoof',
    createdAt: new Date(),
  }),
);
await check(
  'report reason must be a supported enum',
  'deny',
  addDoc(collection(aliceDb(), 'reports'), {
    reporterUid: ALICE,
    reportedUid: BOB,
    reason: 'unknown',
    createdAt: new Date(),
  }),
);
await check(
  'reporter cannot report self',
  'deny',
  addDoc(collection(aliceDb(), 'reports'), {
    reporterUid: ALICE,
    reportedUid: ALICE,
    reason: 'spam',
    createdAt: new Date(),
  }),
);
await check(
  'report details rejects more than 2000 characters',
  'deny',
  addDoc(collection(aliceDb(), 'reports'), {
    reporterUid: ALICE,
    reportedUid: BOB,
    reason: 'spam',
    details: 'a'.repeat(2001),
    createdAt: new Date(),
  }),
);
await check(
  'report rejects unknown fields',
  'deny',
  addDoc(collection(aliceDb(), 'reports'), {
    reporterUid: ALICE,
    reportedUid: BOB,
    reason: 'spam',
    createdAt: new Date(),
    unexpected: true,
  }),
);
await check('normal user cannot read reports', 'deny', getDoc(doc(aliceDb(), 'reports', 'seed1')));
await check('normal user cannot list reports', 'deny', getDocs(collection(aliceDb(), 'reports')));

// =========================================================
// admin-only moderation collections
// =========================================================
console.log('moderation:');
await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'reportReviews', 'seed1'), {
    reportId: 'seed1',
    reporterUid: ALICE,
    reportedUid: BOB,
    status: 'open',
    severity: 'medium',
    action: 'none',
    adminNotes: 'seeded',
    createdAt: new Date(),
    updatedAt: new Date(),
    reviewedBy: 'admin',
  });
  await setDoc(doc(db, 'moderationReviews', 'review1'), {
    reportId: 'seed1',
    reporterUid: ALICE,
    reportedUid: BOB,
    status: 'open',
    severity: 'medium',
    action: 'none',
    adminNotes: 'seeded',
    createdAt: new Date(),
    updatedAt: new Date(),
    reviewedBy: 'admin',
  });
  await setDoc(doc(db, 'userModeration', BOB), {
    uid: BOB,
    status: 'warned',
    reason: 'seeded',
    sourceReportId: 'seed1',
    updatedAt: new Date(),
    updatedBy: 'admin',
  });
});
await check(
  'normal user cannot read report review',
  'deny',
  getDoc(doc(aliceDb(), 'reportReviews', 'seed1')),
);
await check(
  'normal user cannot list report reviews',
  'deny',
  getDocs(collection(aliceDb(), 'reportReviews')),
);
await check(
  'normal user cannot write report review',
  'deny',
  setDoc(doc(aliceDb(), 'reportReviews', 'seed2'), {
    reportId: 'seed2',
    reporterUid: ALICE,
    reportedUid: BOB,
    status: 'open',
    severity: 'low',
    action: 'none',
    adminNotes: 'client attempt',
    createdAt: new Date(),
    updatedAt: new Date(),
    reviewedBy: ALICE,
  }),
);
await check(
  'normal user cannot read moderation review',
  'deny',
  getDoc(doc(aliceDb(), 'moderationReviews', 'review1')),
);
await check(
  'normal user cannot write moderation review',
  'deny',
  setDoc(doc(aliceDb(), 'moderationReviews', 'review2'), {
    reportId: 'seed1',
    reporterUid: ALICE,
    reportedUid: BOB,
    status: 'reviewing',
    severity: 'medium',
    action: 'warning',
    adminNotes: 'client attempt',
    createdAt: new Date(),
    updatedAt: new Date(),
    reviewedBy: ALICE,
  }),
);
await check(
  'reported user cannot read own moderation status',
  'deny',
  getDoc(doc(bobDb(), 'userModeration', BOB)),
);
await check(
  'unrelated user cannot read moderation status',
  'deny',
  getDoc(doc(carolDb(), 'userModeration', BOB)),
);
await check(
  'normal user cannot write user moderation status',
  'deny',
  setDoc(doc(aliceDb(), 'userModeration', ALICE), {
    uid: ALICE,
    status: 'active',
    reason: 'client attempt',
    sourceReportId: 'seed1',
    updatedAt: new Date(),
    updatedBy: ALICE,
  }),
);

// =========================================================
// account deletion requests
// =========================================================
console.log('accountDeletionRequests:');
await resetEligibleUsers();
await seed(async (db) => {
  await setDoc(doc(db, 'accountDeletionRequests', BOB), {
    uid: BOB,
    requestId: BOB,
    requestedBy: BOB,
    status: 'scheduled',
    reasonCategory: 'user_requested',
    retentionPolicyVersion: 'draft-1',
    requestedAt: new Date(),
    updatedAt: new Date(),
    scheduledFor: new Date(),
  });
});
await check(
  'owner cannot directly create a deletion request',
  'deny',
  setDoc(doc(aliceDb(), 'accountDeletionRequests', ALICE), {
    uid: ALICE,
    requestId: ALICE,
    requestedBy: ALICE,
    status: 'requested',
    reasonCategory: 'user_requested',
    retentionPolicyVersion: 'draft-1',
    requestedAt: new Date(),
    updatedAt: new Date(),
  }),
);
await check(
  'user can read own account deletion request',
  'allow',
  getDoc(doc(bobDb(), 'accountDeletionRequests', BOB)),
);
await check(
  "user cannot read another user's account deletion request",
  'deny',
  getDoc(doc(aliceDb(), 'accountDeletionRequests', BOB)),
);
await check(
  'user cannot list all account deletion requests',
  'deny',
  getDocs(collection(aliceDb(), 'accountDeletionRequests')),
);
await check(
  'user cannot create account deletion request for another uid',
  'deny',
  setDoc(doc(aliceDb(), 'accountDeletionRequests', BOB), {
    uid: BOB,
    requestId: BOB,
    requestedBy: BOB,
    status: 'requested',
    reasonCategory: 'user_requested',
    retentionPolicyVersion: 'draft-1',
    requestedAt: new Date(),
    updatedAt: new Date(),
  }),
);
await check(
  'account deletion request uid must match doc id',
  'deny',
  setDoc(doc(aliceDb(), 'accountDeletionRequests', ALICE), {
    uid: BOB,
    requestId: ALICE,
    requestedBy: BOB,
    status: 'requested',
    reasonCategory: 'user_requested',
    retentionPolicyVersion: 'draft-1',
    requestedAt: new Date(),
    updatedAt: new Date(),
  }),
);
await check(
  'account deletion request status is client-fixed to requested',
  'deny',
  setDoc(doc(aliceDb(), 'accountDeletionRequests', ALICE), {
    uid: ALICE,
    requestId: ALICE,
    requestedBy: ALICE,
    status: 'completed',
    reasonCategory: 'user_requested',
    retentionPolicyVersion: 'draft-1',
    requestedAt: new Date(),
    updatedAt: new Date(),
  }),
);
for (const [key, value] of Object.entries({
  requestGeneration: 'fake',
  leaseOwner: 'fake',
  attemptCount: 1,
  leaseExpiresAt: new Date(),
  processingStartedAt: new Date(),
  externalOperation: 'auth',
})) {
  await check(
    'owner cannot forge ' + key + ' during cancellation',
    'deny',
    updateDoc(doc(bobDb(), 'accountDeletionRequests', BOB), { status: 'cancelled', [key]: value }),
  );
  const db = carolDb();
  await check(
    'owner cannot create internal ' + key,
    'deny',
    setDoc(doc(db, 'accountDeletionRequests', CAROL), {
      uid: CAROL,
      requestedBy: CAROL,
      requestId: CAROL,
      status: 'requested',
      [key]: value,
    }),
  );
}
await check(
  'owner cannot claim deletion',
  'deny',
  updateDoc(doc(bobDb(), 'accountDeletionRequests', BOB), { status: 'processing' }),
);
await check(
  'owner cannot directly cancel a scheduled request',
  'deny',
  updateDoc(doc(bobDb(), 'accountDeletionRequests', BOB), {
    status: 'cancelled',
    cancelledAt: new Date(),
    updatedAt: new Date(),
  }),
);
await seed(async (db) => {
  await updateDoc(doc(db, 'accountDeletionRequests', BOB), { status: 'processing' });
});
await check(
  'owner cannot cancel after claim',
  'deny',
  updateDoc(doc(bobDb(), 'accountDeletionRequests', BOB), { status: 'cancelled' }),
);
await check(
  'audit collection is client denied',
  'deny',
  getDoc(doc(bobDb(), 'accountDeletionAudit', 'audit')),
);

// =========================================================
// users/{uid}/pushTokens/{deviceId}
// =========================================================
for (const path of [
  'notificationOutbox/forged',
  'pushTokenOwners/forged',
  'pushMaintenance/queueCursor',
]) {
  await check('T04 server state ' + path, 'deny', setDoc(doc(aliceDb(), path), { status: 'sent' }));
}
console.log('pushTokens:');
await resetEligibleUsers();
const pushToken = (uid, deviceId, extra = {}) => ({
  uid,
  token: 'ExponentPushToken[not-a-real-token]',
  platform: 'ios',
  deviceId,
  enabled: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  lastSeenAt: new Date(),
  invalidatedAt: null,
  invalidReason: null,
  ...extra,
});
await seed(async (db) => {
  await setDoc(doc(db, 'users', BOB, 'pushTokens', 'bob-device'), pushToken(BOB, 'bob-device'));
});
await check(
  'direct registration requires the server callable',
  'deny',
  setDoc(
    doc(aliceDb(), 'users', ALICE, 'pushTokens', 'alice-device'),
    pushToken(ALICE, 'alice-device'),
  ),
);
await check(
  'other user cannot register a token for owner',
  'deny',
  setDoc(
    doc(aliceDb(), 'users', BOB, 'pushTokens', 'other-device'),
    pushToken(BOB, 'other-device'),
  ),
);
await check(
  'other user cannot update a token',
  'deny',
  updateDoc(doc(aliceDb(), 'users', BOB, 'pushTokens', 'bob-device'), { enabled: false }),
);
await check(
  'owner cannot swap token uid',
  'deny',
  updateDoc(doc(bobDb(), 'users', BOB, 'pushTokens', 'bob-device'), { uid: ALICE }),
);
await check(
  'invalidation requires the server callable',
  'deny',
  updateDoc(doc(bobDb(), 'users', BOB, 'pushTokens', 'bob-device'), {
    enabled: false,
    invalidatedAt: new Date(),
    invalidReason: 'signed_out',
    updatedAt: new Date(),
  }),
);
await check(
  'push token rejects more than 4096 characters',
  'deny',
  setDoc(
    doc(aliceDb(), 'users', ALICE, 'pushTokens', 'long-token'),
    pushToken(ALICE, 'long-token', { token: 'a'.repeat(4097) }),
  ),
);
await check(
  'push token rejects deviceId longer than 128 characters',
  'deny',
  setDoc(
    doc(aliceDb(), 'users', ALICE, 'pushTokens', 'a'.repeat(129)),
    pushToken(ALICE, 'a'.repeat(129)),
  ),
);
await check(
  'unauthenticated push token access is denied',
  'deny',
  getDoc(doc(anonDb(), 'users', BOB, 'pushTokens', 'bob-device')),
);
await check(
  'client cannot write server delivery fields',
  'deny',
  updateDoc(doc(bobDb(), 'users', BOB, 'pushTokens', 'bob-device'), { lastDeliveryAt: new Date() }),
);
await check(
  'owner cannot list tokens',
  'deny',
  getDocs(collection(bobDb(), 'users', BOB, 'pushTokens')),
);

// =========================================================
await resetEligibleUsers();
const session = aliceDb();
const ownerProfile = doc(session, 'profiles', ALICE);
const intake = {
  uid: ALICE,
  requestId: ALICE,
  requestedBy: ALICE,
  scheduledFor: new Date(),
  status: 'scheduled',
};
const state = (overrides) =>
  seed((db) => setDoc(doc(db, 'accountDeletionRequests', ALICE), { ...intake, ...overrides }));
await state({});
const v2 = {
  lifecycleVersion: 2,
  requestGeneration: 'v2:10000000-1000-4000-8000-000000000001',
  previousGeneration: null,
  requestedAt: intake.scheduledFor,
  updatedAt: new Date(),
  nextAttemptAt: intake.scheduledFor,
};
await state(v2);
await check('current UUID scheduled access', 'allow', setDoc(ownerProfile, profile(ALICE, true)));
await state({ ...v2, nextAttemptAt: null });
await check(
  'invalid V2 deadline denies access',
  'deny',
  setDoc(ownerProfile, profile(ALICE, true)),
);
await state({});
await check('scheduled profile create', 'allow', setDoc(ownerProfile, profile(ALICE, true)));
await disableNetwork(session);
const queued = setDoc(ownerProfile, profile(ALICE, true));
await state({ status: 'processing' });
await enableNetwork(session);
await check('queued write rejected on reconnect', 'deny', queued);
await check('pre-claim session profile update', 'deny', updateDoc(ownerProfile, { bio: 'hello' }));
await check('processing profile get', 'deny', getDocFromServer(ownerProfile));
await check('processing list', 'deny', getDocs(collection(session, 'profiles')));
await check(
  'processing transaction',
  'deny',
  runTransaction(session, async (tx) => {
    tx.set(ownerProfile, profile(ALICE, true));
  }),
);
await seed((db) => deleteDoc(doc(db, 'profiles', ALICE)));
await check('processing profile recreation', 'deny', setDoc(ownerProfile, profile(ALICE, true)));
await check(
  'processing status get',
  'allow',
  getDoc(doc(session, 'accountDeletionRequests', ALICE)),
);
await seed((db) => setDoc(doc(db, 'matches', 'pair'), { memberUids: [ALICE, BOB] }));
for (const [label, allow] of [
  ['processing', 'deny'],
  ['cancelled', 'deny'],
]) {
  if (label === 'cancelled') await state({ status: 'cancelled', cancelledAt: new Date() });
  for (const action of ['skip', 'connect'])
    await check(
      label + ' ' + action,
      allow,
      setDoc(doc(session, 'swipes', 'alice_' + action + '-target'), {
        fromUid: ALICE,
        toUid: action + '-target',
        createdAt: new Date(),
        action,
      }),
    );
  await check(
    label + ' cannot replace skip with connect',
    'deny',
    setDoc(doc(session, 'swipes', 'alice_skip-target'), {
      fromUid: ALICE,
      toUid: 'skip-target',
      action: 'connect',
      createdAt: new Date(),
    }),
  );
  const batch = writeBatch(session);
  batch.set(doc(session, 'matches', 'pair', 'messages', 'one'), {
    fromUid: ALICE,
    text: 'hello',
    sentAt: serverTimestamp(),
  });
  batch.update(doc(session, 'matches', 'pair'), {
    lastMessageId: 'one',
    lastMessage: 'hello',
    lastSentAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await check(label + ' chat batch', allow, batch.commit());
  await check(
    label + ' direct token registration',
    'deny',
    setDoc(doc(session, 'users', ALICE, 'pushTokens', 'device'), pushToken(ALICE, 'device')),
  );
}
await check('cancelled profile restored', 'allow', setDoc(ownerProfile, profile(ALICE, true)));
for (const bad of [
  { status: 'retryable_failed' },
  { status: 'permanently_failed' },
  { status: 'completed' },
  { status: 'unknown' },
  { requestedBy: BOB },
  { externalOperation: 'storage' },
  { status: 'cancelled', cancelledAt: new Date(), attemptCount: 1 },
]) {
  await state(bad);
  await check(
    'held profile write ' + JSON.stringify(bad),
    'deny',
    setDoc(ownerProfile, profile(ALICE, true)),
  );
}
await state({ status: 'processing' });
const peer = bobDb();
await check(
  'peer block of processing user',
  'allow',
  setDoc(doc(peer, 'blocks', 'bob_alice'), {
    blockerUid: BOB,
    blockedUid: ALICE,
    createdAt: new Date(),
  }),
);
await check(
  'Direct write denied / peer report of processing user',
  'deny',
  addDoc(collection(peer, 'reports'), {
    reporterUid: BOB,
    reportedUid: ALICE,
    reason: 'spam',
    createdAt: new Date(),
  }),
);

for (const name of [
  'moderationRoles',
  'moderationAudit',
  'usageLimits',
  'moderationAppeals',
  'userModerationStatus',
]) {
  const ref = doc(aliceDb(), name, ALICE);
  await check(name + ' private', 'deny', getDoc(ref));
  await check(name + ' protected', 'deny', setDoc(ref, { active: true }));
}
await resetEligibleUsers();
await seed((db) => setDoc(doc(db, 'profiles', ALICE), profile(ALICE, true)));
const offline = aliceDb();
await disableNetwork(offline);
const moderatedWrite = assertFails(setDoc(doc(offline, 'profiles', ALICE), profile(ALICE, true)));
await seed((db) =>
  setDoc(doc(db, 'userModerationStatus', ALICE), {
    uid: ALICE,
    action: 'ban',
    generation: 1,
    revoked: false,
    effectiveAt: new Date(0),
    until: null,
  }),
);
await enableNetwork(offline);
await moderatedWrite;
console.log('PASS T41 offline pending profile denied');
await check('ban hides public profile', 'deny', getDoc(doc(bobDb(), 'profiles', ALICE)));
await check(
  'ban preserves protection',
  'allow',
  setDoc(doc(offline, 'blocks', 'alice_bob'), {
    blockerUid: ALICE,
    blockedUid: BOB,
    createdAt: new Date(),
  }),
);
await testEnv.clearFirestore();
const fresh = aliceDb();
const save = (data) => setDoc(doc(fresh, 'profiles', ALICE), { ...profile(ALICE, true), ...data });
await check('no consent profile', 'deny', save({}));
await check(
  'cannot self attest by direct write',
  'deny',
  setDoc(receipt(fresh, ALICE), record(ALICE)),
);
await check(
  'no consent allows block',
  'allow',
  setDoc(doc(fresh, 'blocks', 'alice_bob'), {
    blockerUid: ALICE,
    blockedUid: BOB,
    createdAt: serverTimestamp(),
  }),
);
for (const patch of [{ adult: false }, { hash: 'stale' }, { uid: BOB }, { version: 'old' }]) {
  await seed((db) => setDoc(receipt(db, ALICE), { ...record(ALICE), ...patch }));
  await check('invalid policy ' + Object.keys(patch)[0], 'deny', save({}));
}
await seed((db) => setDoc(receipt(db, ALICE), record(ALICE)));
await check('receipt immutable', 'deny', deleteDoc(receipt(fresh, ALICE)));
const extra = { nativeLangs: ['ja', 'fr'], targetLangs: ['en', 'ko', 'de'] };
await check('free cannot use paid capacity', 'deny', save(extra));
await check('alias cannot bypass limit', 'deny', save({ nativeLangs: ['fr'] }));
const grant = {
  uid: ALICE,
  active: true,
  plan: 'premium',
  expiresAt: new Date(Date.now() + 3600000),
};
for (const patch of [
  { active: false },
  { uid: BOB },
  { expiresAt: new Date(1) },
  { expiresAt: null },
  {},
]) {
  await seed((db) => setDoc(doc(db, 'entitlements', ALICE), { ...grant, ...patch }));
  await check(
    'premium checks ' + JSON.stringify(patch),
    Object.keys(patch).length ? 'deny' : 'allow',
    save(extra),
  );
}
await testEnv.cleanup();
console.log(`\nRules tests: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log(`Failing: ${failures.join(', ')}`);
  process.exit(1);
}
process.exit(0);
