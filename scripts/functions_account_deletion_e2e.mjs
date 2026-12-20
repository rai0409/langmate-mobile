import { seedCurrentConsent } from './consent_fixture.mjs';
import { localRuntime } from '../functions/lib/config/isolation.js';
import assert from 'node:assert/strict';
import { initializeTestEnvironment, assertFails } from '@firebase/rules-unit-testing';
import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import { createRequire } from 'node:module';
import {
  processDeletion,
  processDueRequests,
  scheduleCreatedRequest,
  LEASE_MS,
  MAX_ATTEMPTS,
  SCHEDULER_CONCURRENCY,
} from '../functions/lib/accountDeletionProcessor.js';
const requireFunctions = createRequire(new URL('../functions/package.json', import.meta.url));
const { initializeApp, applicationDefault } = requireFunctions('firebase-admin/app');
const { getFirestore } = requireFunctions('firebase-admin/firestore');
for (const key of [
  'FIRESTORE_EMULATOR_HOST',
  'FIREBASE_AUTH_EMULATOR_HOST',
  'FIREBASE_STORAGE_EMULATOR_HOST',
]) {
  assert.match(
    process.env[key] ?? '',
    /^(127\.0\.0\.1|localhost|\[::1\]):[0-9]+$/,
    key + ' must be loopback',
  );
}
const projectId = 'demo-langmate';
assert.equal(process.env.GCLOUD_PROJECT ?? projectId, projectId);
process.env.STORAGE_EMULATOR_HOST = 'http://' + process.env.FIREBASE_STORAGE_EMULATOR_HOST;
if (!localRuntime()) throw new Error('Synthetic data requires the isolated emulator suite.');

initializeApp({
  credential: applicationDefault(),
  projectId,
  storageBucket: projectId + '.appspot.com',
});
const db = getFirestore();
const uid = 'account-delete-e2e-user',
  other = 'account-delete-e2e-other';
const req = db.doc(`accountDeletionRequests/${uid}`);
const now = Date.now();
const base = (extra = {}) => ({
  uid,
  requestId: extra.uid ?? uid,
  requestedBy: extra.uid ?? uid,
  status: 'scheduled',
  scheduledFor: new Date(now - 1),
  nextAttemptAt: new Date(now - 1),
  requestedAt: new Date(now - 2),
  ...extra,
});
await req.set(base());
await db.doc(`profiles/${uid}`).set({ email: 'never-audit@example.test', displayName: 'Private' });
await db.doc(`profiles/${other}`).set({ displayName: 'Other' });
await db.doc(`users/${uid}/pushTokens/device`).set({ token: 'secret-token', enabled: true });
await db.doc(`users/${other}/pushTokens/device`).set({ token: 'other', enabled: true });
await db.doc('notificationOutbox/pending').set({
  recipientUid: uid,
  status: 'processing',
  deliveryPhase: 'claimed',
  // An active claim has a lease. Missing leases are recovered as unknown by
  // the concurrent outbox trigger (covered independently by DELIVERY-01).
  deliveryAttemptId: 'live-claim',
  leaseExpiresAt: new Date(now + 600_000),
});
const uncertainPush = db.doc('notificationOutbox/old-dispatch');
await uncertainPush.set({
  senderUid: uid,
  status: 'processing',
  deliveryAttemptId: 'existing-attempt',
});
await db.doc('notificationOutbox/sent').set({ recipientUid: uid, status: 'sent' });
await db.doc('notificationOutbox/other').set({ recipientUid: other, status: 'sent' });
await db.doc(`blocks/${uid}_${other}`).set({ blockerUid: uid, blockedUid: other });
await db.doc(`blocks/${other}_${uid}`).set({ blockerUid: other, blockedUid: uid });
await db.doc(`blocks/${other}_third`).set({ blockerUid: other, blockedUid: 'third' });
const sharedMatch = db.doc('matches/finalization-shared');
const ownState = sharedMatch.collection('memberStates').doc(uid);
const otherState = sharedMatch.collection('memberStates').doc(other);
const message = sharedMatch.collection('messages').doc('retained');
const safetyReport = db.doc('reports/finalization-shared');
await sharedMatch.set({ memberUids: [uid, other] });
await ownState.set({ muted: true });
await otherState.set({ muted: false });
await message.set({ fromUid: uid, text: 'retained fixture' });
await safetyReport.set({ reportedUid: uid, reporterUid: other });
const steps = [];
const prefixes = [];
let statusAtAuth;
await processDeletion(uid, db, {
  deletePrefix: async (id) => {
    prefixes.push(`profilePhotos/${id}/`);
    return 0;
  },
  deleteAuth: async () => {
    statusAtAuth = (await req.get()).data().status;
    steps.push('auth');
  },
  observe: (s) => steps.push(s),
});
let result = (await req.get()).data();
assert.equal(result.status, 'completed');
assert.equal((await db.doc(`users/${uid}/pushTokens/device`).get()).exists, false);
assert.equal((await db.doc(`users/${other}/pushTokens/device`).get()).data().enabled, true);
assert.equal((await db.doc('notificationOutbox/pending').get()).data().status, 'skipped');
assert.equal((await uncertainPush.get()).get('status'), 'delivery_unknown');
assert.equal((await uncertainPush.get()).get('deliveryAttemptId'), 'existing-attempt');
assert.equal((await db.doc('notificationOutbox/sent').get()).data().status, 'sent');
assert.equal((await db.doc('notificationOutbox/other').get()).data().status, 'sent');
assert.equal((await db.doc(`profiles/${uid}`).get()).exists, false);
assert.equal((await db.doc(`profiles/${other}`).get()).exists, true);
assert.equal((await db.doc(`blocks/${uid}_${other}`).get()).exists, true);
assert.equal((await db.doc(`blocks/${other}_${uid}`).get()).exists, true);
assert.equal((await db.doc(`blocks/${other}_third`).get()).exists, true);
assert.equal((await ownState.get()).exists, false);
for (const ref of [sharedMatch, otherState, message, safetyReport])
  assert.equal((await ref.get()).exists, true);
assert.deepEqual(prefixes, [`profilePhotos/${uid}/`]);
assert.equal(statusAtAuth, 'processing');
assert.ok(steps.indexOf('auth') > steps.indexOf('storage'));
assert.ok(steps.indexOf('completion_audit') > steps.indexOf('auth'));
assert.ok(steps.indexOf('completed') > steps.indexOf('completion_audit'));
const audit = await db.collection('accountDeletionAudit').get();
assert.ok(audit.size >= 2);
for (const d of audit.docs) {
  const x = JSON.stringify(d.data());
  assert.ok(
    !x.includes('never-audit@example.test') && !x.includes('secret-token') && !x.includes(uid),
  );
}
const retry = db.doc('accountDeletionRequests/retry');
await retry.set(base({ uid: 'retry', status: 'scheduled', nextAttemptAt: new Date(now - 1) }));
const retained = [
  [other, retry.id],
  [retry.id, 'third'],
].map(([from, to]) => db.doc('blocks/' + from + '_' + to));
await retained[0].set({ blockerUid: other, blockedUid: retry.id });
await retained[1].set({ blockerUid: retry.id, blockedUid: 'third' });
await processDeletion('retry', db, {
  deletePrefix: async () => 0,
  deleteAuth: async () => {
    throw Object.assign(new Error('temporary auth failure'), { code: 'auth/internal-error' });
  },
});
assert.equal((await retry.get()).data().status, 'retryable_failed');
assert.equal((await retry.get()).get('externalOperation'), 'auth');
const unexpectedCalls = [];
const noExternal = {
  observe: (step) => unexpectedCalls.push(step),
  deletePrefix: async () => {
    unexpectedCalls.push('deletePrefix');
    return 0;
  },
  deleteAuth: async () => {
    unexpectedCalls.push('deleteAuth');
  },
};
// A malformed intake remains held, with no side effects even when dispatch is called directly.
const { safeIntake } = await import('../functions/lib/accountAccess.js');
const invalidRef = db.doc('accountDeletionRequests/invalid-intake');
const validIntake = {
  ...base({ uid: invalidRef.id }),
  lifecycleVersion: 2,
  requestGeneration: 'v2:' + crypto.randomUUID(),
  previousGeneration: null,
  requestedAt: new Date(now - 100),
  updatedAt: new Date(now - 100),
};
for (const [label, patch] of Object.entries({
  missingDeadline: { scheduledFor: undefined },
  conflictingDeadline: { nextAttemptAt: new Date(0) },
  invertedDeadline: { requestedAt: new Date(now + 100) },
  wrongUid: { uid: other },
  wrongRequestId: { requestId: other },
  wrongRequester: { requestedBy: other },
  invalidGeneration: { requestGeneration: 'v2:invalid' },
  wrongLegacyGeneration: {
    lifecycleVersion: undefined,
    previousGeneration: undefined,
    requestGeneration: '1:2',
  },
  reserved: { externalOperation: 'storage' },
  cancelled: { status: 'cancelled', cancelledAt: new Date(now) },
})) {
  const fixture = Object.fromEntries(
    Object.entries({ ...validIntake, ...patch }).filter(([, v]) => v !== undefined),
  );
  await invalidRef.set(fixture);
  const before = await invalidRef.get();
  await processDeletion(invalidRef.id, db, noExternal);
  const after = await invalidRef.get();
  assert.ok(after.updateTime.isEqual(before.updateTime), label);
  assert.equal(safeIntake(after), label === 'cancelled', label);
  assert.deepEqual(unexpectedCalls, [], label);
  console.log('PASS invalid claim fenced: ' + label);
}
await retry.update({ nextAttemptAt: new Date(0) });
await processDeletion('retry', db, noExternal);
assert.equal((await retry.get()).get('attemptCount'), 1);
for (const block of retained) assert.equal((await block.get()).exists, true);
assert.equal((await retry.get()).get('externalOperation'), 'auth');
const rules = await initializeTestEnvironment({ projectId });
try {
  const client = rules.authenticatedContext(retry.id).firestore();
  const privateRecord = doc(client, 'accountDeletionFinalizations/' + retry.id);
  await assertFails(getDoc(privateRecord));
  await assertFails(setDoc(privateRecord, { status: 'verified' }));
  await db.doc('matches/block-hold').set({ memberUids: [other, retry.id] });
  await assertFails(
    setDoc(doc(client, 'matches/block-hold/messages/probe'), {
      fromUid: retry.id,
      text: 'probe',
      sentAt: serverTimestamp(),
    }),
  );
  await assertFails(
    setDoc(doc(client, 'swipes/' + retry.id + '_' + other), {
      fromUid: retry.id,
      toUid: other,
      action: 'connect',
      createdAt: new Date(),
    }),
  );
} finally {
  await rules.cleanup();
}
// Simulate operator reconciliation of this known fake RPC before releasing the hold.
await retry.update({ externalOperation: null });
await processDeletion('retry', db, { deletePrefix: async () => 0, deleteAuth: async () => {} });
assert.equal((await retry.get()).data().status, 'completed');
const missing = db.doc('accountDeletionRequests/missing-auth');
await missing.set(
  base({ uid: 'missing-auth', status: 'scheduled', nextAttemptAt: new Date(now - 1) }),
);
await processDeletion('missing-auth', db, {
  deletePrefix: async () => 0,
  deleteAuth: async () => {
    throw Object.assign(new Error('already deleted'), { code: 'auth/user-not-found' });
  },
});
assert.equal((await missing.get()).data().status, 'completed');
const terminal = db.doc('accountDeletionRequests/terminal');
const terminalWrite = await terminal.set(base({ uid: 'terminal' }));
await terminal.update({
  status: 'retryable_failed',
  attemptCount: MAX_ATTEMPTS - 1,
  externalOperation: null,
  leaseOwner: 'previous-owner',
  leaseExpiresAt: null,
  processingStartedAt: new Date(now - 2),
  requestGeneration: terminalWrite.writeTime.seconds + ':' + terminalWrite.writeTime.nanoseconds,
});
await processDeletion('terminal', db, {
  deletePrefix: async () => {
    throw new Error('x');
  },
  deleteAuth: async () => {},
});
assert.equal((await terminal.get()).data().status, 'permanently_failed');
console.log('PASS account deletion Functions E2E');

// Make the Admin SDK rerun the actual claim callback after ABORTED. The first
// transaction is rolled back by the SDK before the second reads the cancellation.
const conflict = db.doc('accountDeletionRequests/conflict');
await conflict.set(base({ uid: conflict.id }));
let calls = 0;
const conflictingDb = {
  doc: (path) => db.doc(path),
  runTransaction: (work) =>
    db.runTransaction(async (tx) => {
      if (++calls === 2) await conflict.update({ status: 'cancelled' });
      const claim = await work(tx);
      if (calls === 1) {
        assert.ok(claim);
        throw Object.assign(new Error('abort test transaction'), { code: 10 });
      }
      assert.equal(claim, null);
      return claim;
    }),
};
await processDeletion(conflict.id, conflictingDb, noExternal);
assert.equal(calls, 2);
assert.equal((await conflict.get()).get('status'), 'cancelled');
await conflict.set(base({ uid: conflict.id }));
await assert.rejects(
  processDeletion(
    conflict.id,
    {
      doc: (path) => db.doc(path),
      runTransaction: (work) =>
        db.runTransaction(async (tx) => {
          const claim = await work(tx);
          assert.ok(claim);
          // The callback returns a valid claim. Firestore rejects the whole commit
          // because this additional create has an unsatisfied existence precondition.
          tx.create(db.doc('profiles/' + other), { duplicate: true });
          return claim;
        }),
    },
    noExternal,
  ),
  { code: 6 },
);
assert.equal((await conflict.get()).get('status'), 'scheduled');
await conflict.update({ status: 'cancelled' });

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
for (const outcome of ['continue', 'throw']) {
  const ref = db.doc('accountDeletionRequests/transfer-' + outcome);
  await ref.set(base({ uid: ref.id }));
  let clock = now;
  const entered = deferred(),
    resume = deferred();
  let oldExternal = 0;
  const old = processDeletion(ref.id, db, {
    now: () => clock,
    observe: async (step) => {
      if (step !== 'storage') return;
      entered.resolve();
      await resume.promise;
      if (outcome === 'throw') throw new Error('late failure');
    },
    deletePrefix: async () => ++oldExternal,
    deleteAuth: async () => {
      oldExternal++;
    },
  });
  await entered.promise;
  const owner = (await ref.get()).data();
  clock = owner.leaseExpiresAt.toMillis() - 1;
  await processDeletion(ref.id, db, { ...noExternal, now: () => clock });
  clock++;
  const external = [];
  await Promise.all(
    [1, 2].map(() =>
      processDeletion(ref.id, db, {
        now: () => clock,
        deletePrefix: async () => {
          external.push('storage');
          return 0;
        },
        deleteAuth: async () => {
          external.push('auth');
        },
      }),
    ),
  );
  resume.resolve();
  await old;
  const final = (await ref.get()).data();
  assert.equal(oldExternal, 0);
  assert.deepEqual(external, ['storage', 'auth']);
  assert.equal(final.attemptCount, 2);
  assert.notEqual(final.leaseOwner, owner.leaseOwner);
  assert.equal(final.status, 'completed');
}

// Pause inside an external RPC: even strictly after expiry no successor starts.
// An admin-only replacement below deliberately tests the terminal write fence.
for (const outcome of ['resolve', 'reject']) {
  const ref = db.doc('accountDeletionRequests/pinned-' + outcome);
  await ref.set(base({ uid: ref.id }));
  const entered = deferred(),
    resume = deferred();
  let clock = now;
  const old = processDeletion(ref.id, db, {
    now: () => clock,
    deletePrefix: async () => 0,
    deleteAuth: async () => {
      entered.resolve();
      await resume.promise;
      if (outcome === 'reject') throw new Error('late error');
    },
  });
  await entered.promise;
  assert.equal((await ref.get()).get('externalOperation'), 'auth');
  clock += LEASE_MS + 1;
  await processDeletion(ref.id, db, { ...noExternal, now: () => clock });
  assert.equal((await ref.get()).get('attemptCount'), 1);
  // Fault injection only: a normal worker cannot take over a reserved RPC.
  await ref.update({
    leaseOwner: 'administrative-test-owner',
    attemptCount: 2,
    leaseExpiresAt: new Date(clock + LEASE_MS),
  });
  resume.resolve();
  await old;
  assert.equal((await ref.get()).get('status'), 'processing');
  assert.equal((await ref.get()).get('leaseOwner'), 'administrative-test-owner');
}

// Recreate a request between fenced Firestore pages. Even copying old ownership
// fields cannot make the prior invocation valid for the new document incarnation.
const replaced = db.doc('accountDeletionRequests/replaced');
await replaced.set(base({ uid: replaced.id }));
const paused = deferred(),
  resumeAuth = deferred();
let oldAuthCalls = 0;
const stale = processDeletion(replaced.id, db, {
  deletePrefix: async () => 0,
  deleteAuth: async () => {
    oldAuthCalls++;
  },
  observe: async (step) => {
    if (step === 'auth') {
      paused.resolve();
      await resumeAuth.promise;
    }
  },
});
await paused.promise;
const oldData = (await replaced.get()).data();
await replaced.delete();
await replaced.set(oldData);
const newBlock = db.doc('blocks/replaced_other');
await newBlock.set({ blockerUid: replaced.id, blockedUid: 'other' });
resumeAuth.resolve();
await stale;
assert.equal((await newBlock.get()).exists, true);
assert.equal(oldAuthCalls, 0);
assert.equal((await replaced.get()).get('status'), 'processing');

// Time advances inside the worker. Each committed Firestore page renews the lease.
const partial = db.doc('accountDeletionRequests/partial');
await partial.set(base({ uid: partial.id }));
let clock = now;
const partialTokens = db.collection('users/' + partial.id + '/pushTokens');
const devices = db.batch();
for (let i = 0; i < 101; i++)
  devices.set(partialTokens.doc(String(i)), { enabled: true, token: 'fixture' });
await devices.commit();
const partialProfile = db.doc('profiles/' + partial.id);
await partialProfile.set({ displayName: 'Fixture' });
let renewedUntil;
await processDeletion(partial.id, db, {
  now: () => clock,
  observe: async (step) => {
    if (step === 'tokens') clock += 1000;
    if (step === 'outbox') {
      renewedUntil = (await partial.get()).get('leaseExpiresAt').toMillis();
      throw new Error('before external dispatch');
    }
  },
  deletePrefix: assert.fail,
  deleteAuth: assert.fail,
});
assert.equal(renewedUntil, clock + LEASE_MS);
const failed = (await partial.get()).data();
assert.equal(failed.status, 'retryable_failed');
assert.equal((await partialProfile.get()).exists, true);
const invalidated = await partialTokens.get();
assert.equal(invalidated.size, 101);
assert.ok(
  invalidated.docs.every((d) => d.get('enabled') === false && d.get('token') === undefined),
);
clock = failed.nextAttemptAt.toMillis() - 1;
await processDeletion(partial.id, db, { ...noExternal, now: () => clock });
clock++;
await processDeletion(partial.id, db, {
  now: () => clock,
  deletePrefix: async () => 0,
  deleteAuth: async () => {},
});
assert.equal((await partial.get()).get('status'), 'completed');
assert.equal((await partialProfile.get()).exists, false);
assert.equal((await partial.get()).get('attemptCount'), 2);

// The service acknowledged deletion but completion has not committed. Redelivery
// after timeout must preserve the reservation and never issue a second UID delete.
const interrupted = db.doc('accountDeletionRequests/auth-interrupted');
await interrupted.set(base({ uid: interrupted.id }));
let authDeletes = 0;
await processDeletion(interrupted.id, db, {
  now: () => clock,
  deletePrefix: async () => 0,
  deleteAuth: async () => {
    authDeletes++;
  },
  observe: (step) => {
    if (step === 'completion_audit') clock += LEASE_MS;
  },
});
await processDeletion(interrupted.id, db, { ...noExternal, now: () => clock });
assert.equal(authDeletes, 1);
assert.equal((await interrupted.get()).get('status'), 'processing');
assert.equal((await interrupted.get()).get('externalOperation'), 'auth');

const events = db.doc('accountDeletionRequests/events');
const initialRequest = { uid: events.id, status: 'requested' };
const created = await events.create(initialRequest);
// The create event's immutable version, independent of the background trigger's timing.
const first = {
  ref: events,
  createTime: created.writeTime,
  updateTime: created.writeTime,
  get: (field) => initialRequest[field],
};
// Wait for the registered onCreate function to schedule the request. Replay its
// immutable snapshot below to exercise redelivery after the original commit.
const scheduled = await new Promise((resolve, reject) => {
  const stop = events.onSnapshot((snap) => {
    if (snap.get('status') === 'scheduled') {
      clearTimeout(timeout);
      stop();
      resolve(snap.data());
    }
  }, reject);
  const timeout = setTimeout(() => {
    stop();
    reject(new Error('onCreate did not schedule the request'));
  }, 30000);
});
assert.equal(
  scheduled.requestGeneration,
  created.writeTime.seconds + ':' + created.writeTime.nanoseconds,
);
await scheduleCreatedRequest(first);
assert.ok((await events.get()).get('scheduledFor').isEqual(scheduled.scheduledFor));
for (const status of ['cancelled', 'completed']) {
  await events.update({ status });
  await scheduleCreatedRequest(first);
  assert.equal((await events.get()).get('status'), status);
  await processDeletion(events.id, db, noExternal);
}
await events.delete();
// A non-requested fixture prevents the background create trigger scheduling it.
await events.set({ uid: events.id, status: 'cancelled' });
await events.update({ status: 'requested' });
await scheduleCreatedRequest(first);
assert.equal((await events.get()).get('status'), 'requested');
await events.update(base({ uid: events.id }));
await processDeletion(events.id, db, noExternal, scheduled.requestGeneration);
assert.equal((await events.get()).get('status'), 'scheduled');
await events.update({ status: 'cancelled' });

const batch = db.batch();
for (let i = 0; i < 101; i++) {
  const ref = db.doc('accountDeletionRequests/future-' + i);
  batch.set(
    ref,
    base({
      uid: ref.id,
      scheduledFor: new Date(now + 86400000),
      nextAttemptAt: new Date(now + 86400000),
    }),
  );
}
const late = db.doc('accountDeletionRequests/zz-due');
batch.set(late, base({ uid: late.id }));
const legacyDue = db.doc('accountDeletionRequests/legacy-due');
batch.set(legacyDue, {
  uid: legacyDue.id,
  requestId: legacyDue.id,
  requestedBy: legacyDue.id,
  status: 'scheduled',
  scheduledFor: new Date(now),
});
for (let i = 0; i < 101; i++) {
  const ref = db.doc('accountDeletionRequests/held-' + i);
  batch.set(
    ref,
    base({
      uid: ref.id,
      status: 'processing',
      externalOperation: 'auth',
      leaseExpiresAt: new Date(1),
    }),
  );
}
const failedClaim = db.doc('accountDeletionRequests/failing-claim');
batch.set(
  failedClaim,
  base({
    uid: failedClaim.id,
    status: 'processing',
    externalOperation: null,
    attemptCount: 1,
    requestGeneration: 'fixture',
    leaseOwner: 'fixture',
    processingStartedAt: new Date(0),
    leaseExpiresAt: new Date(0),
  }),
);
for (let i = 0; i < 8; i++) {
  const ref = db.doc('accountDeletionRequests/parallel-' + i);
  batch.set(ref, base({ uid: ref.id }));
}
await batch.commit();
const failedClaimTime = (await failedClaim.get()).createTime;
await failedClaim.update({
  requestGeneration: failedClaimTime.seconds + ':' + failedClaimTime.nanoseconds,
});
const recoverable = [];
for (const status of ['processing', 'retryable_failed']) {
  const ref = db.doc('accountDeletionRequests/recover-' + status);
  const created = await ref.set(base({ uid: ref.id }));
  await ref.update({
    status,
    attemptCount: 1,
    leaseOwner: 'fixture-owner',
    externalOperation: null,
    requestGeneration: created.writeTime.seconds + ':' + created.writeTime.nanoseconds,
    processingStartedAt: new Date(0),
    leaseExpiresAt: status === 'processing' ? new Date(2) : null,
  });
  recoverable.push(ref);
}
let failures = 0,
  active = 0,
  peak = 0;
const dispatchDb = {
  collection: db.collection.bind(db),
  doc: db.doc.bind(db),
  runTransaction: (work) =>
    db.runTransaction(async (tx) => {
      active++;
      peak = Math.max(peak, active);
      try {
        return await work({
          get: async (ref) => {
            if (ref.path === failedClaim.path) {
              failures++;
              throw new Error('injected claim read failure');
            }
            return tx.get(ref);
          },
          update: tx.update.bind(tx),
        });
      } finally {
        active--;
      }
    }),
};
await processDueRequests(dispatchDb, { deletePrefix: async () => 0, deleteAuth: async () => {} });
for (const ref of recoverable) assert.equal((await ref.get()).get('status'), 'completed');
assert.equal(failures, 1);
assert.ok(peak > 1 && peak <= SCHEDULER_CONCURRENCY);
assert.equal(
  (await db.doc('accountDeletionRequests/held-100').get()).get('externalOperation'),
  'auth',
);
assert.equal((await late.get()).get('status'), 'completed');
assert.equal((await legacyDue.get()).get('status'), 'completed');
console.log(
  'PASS transaction replay, fencing, irreversible reservations, retries, generations and pagination',
);

assert.deepEqual(unexpectedCalls, []);

// Exercise the production Admin SDK paths against isolated Auth and Storage emulators.
const { getAuth } = requireFunctions('firebase-admin/auth');
const { getStorage } = requireFunctions('firebase-admin/storage');
const account = await getAuth().createUser({});
const bucket = getStorage().bucket();
const avatar = bucket.file('profilePhotos/' + account.uid + '/avatar.jpg');
const survivor = bucket.file('profilePhotos/other-uid/avatar.jpg');
await avatar.save('fixture');
await survivor.save('fixture');
await db.doc('accountDeletionRequests/' + account.uid).set(base({ uid: account.uid }));
await processDeletion(account.uid, db);
assert.equal(
  (await db.doc('accountDeletionRequests/' + account.uid).get()).get('status'),
  'completed',
);
assert.deepEqual((await avatar.exists()).slice(0, 1), [false]);
assert.deepEqual((await survivor.exists()).slice(0, 1), [true]);
await assert.rejects(getAuth().getUser(account.uid), { code: 'auth/user-not-found' });
console.log('PASS Admin SDK Auth and Storage emulator cleanup');

const { changeRequest } = await import('../functions/lib/accountDeletionLifecycle.js');
const { initializeApp: clientApp, deleteApp } = await import('firebase/app');
const {
  getAuth: clientAuth,
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  reauthenticateWithCredential,
} = await import('firebase/auth');
const { getFunctions, connectFunctionsEmulator, httpsCallable } =
  await import('firebase/functions');
const app = clientApp({ projectId, apiKey: 'emulator-only', appId: 'test' }, 'lifecycle');
const authClient = clientAuth(app);
connectAuthEmulator(authClient, 'http://' + process.env.FIREBASE_AUTH_EMULATOR_HOST, {
  disableWarnings: true,
});
const fn = getFunctions(app, 'asia-northeast1');
connectFunctionsEmulator(
  fn,
  '127.0.0.1',
  Number(process.env.FUNCTIONS_EMULATOR_HOST?.split(':').pop() ?? 5001),
);
const submit = httpsCallable(fn, 'requestAccountDeletion');
const cancel = httpsCallable(fn, 'cancelAccountDeletion');
await assert.rejects(submit({ generation: null }), { code: 'functions/unauthenticated' });
const email = 'lifecycle@example.test';
const password = 'fixture-' + crypto.randomUUID();
const { user } = await createUserWithEmailAndPassword(authClient, email, password);
const { version, hash } = await import('../functions/lib/policy.js');
await httpsCallable(
  fn,
  'safety',
)({ actor: user.uid, kind: 'acceptPolicy', version, hash, adult: true, agree: true });
const ref = db.collection('accountDeletionRequests').doc(user.uid);
await assert.rejects(submit({ uid: other, generation: null }), {
  code: 'functions/permission-denied',
});
assert.equal((await ref.get()).exists, false);
await assert.rejects(
  reauthenticateWithCredential(user, EmailAuthProvider.credential(email, 'incorrect')),
);
assert.equal((await ref.get()).exists, false);
await reauthenticateWithCredential(user, EmailAuthProvider.credential(email, password));
await user.getIdToken(true);
await assert.rejects(submit({ generation: null, scheduledFor: 0 }), {
  code: 'functions/invalid-argument',
});
const start = Promise.withResolvers();
const submits = [1, 2].map(async () => {
  await start.promise;
  return submit({ generation: null });
});
start.resolve();
await Promise.all(submits);
const firstRequest = await ref.get();
assert.equal(firstRequest.get('status'), 'scheduled');
assert.ok(firstRequest.createTime.isEqual(firstRequest.updateTime));
const gen = firstRequest.get('requestGeneration');
await submit({ generation: null });
assert.ok((await ref.get()).updateTime.isEqual(firstRequest.updateTime));
// Pin dispatch before cancellation, then release the worker after the cancel commit.
const dispatchGate = Promise.withResolvers();
const queuedWorker = dispatchGate.promise.then(() =>
  processDeletion(
    user.uid,
    db,
    { now: () => firstRequest.get('scheduledFor').toMillis() + 1 },
    gen,
  ),
);
await cancel({ generation: gen });
dispatchGate.resolve();
await queuedWorker;
assert.equal((await ref.get()).get('status'), 'cancelled');
const cancelledVersion = (await ref.get()).updateTime;
await cancel({ generation: gen });
assert.ok((await ref.get()).updateTime.isEqual(cancelledVersion));
console.log('PASS same-generation cancellation replay preserves committed document');
await assert.rejects(submit({ generation: null }), { code: 'functions/failed-precondition' });
await submit({ generation: gen });
const second = await ref.get();
assert.ok(second.createTime.isEqual(firstRequest.createTime));
assert.notEqual(gen, second.get('requestGeneration'));
await assert.rejects(cancel({ generation: gen }), { code: 'functions/failed-precondition' });
const dueTime = second.get('scheduledFor').toMillis() + 1;
await processDeletion(user.uid, db, { now: () => dueTime }, gen);
assert.equal((await ref.get()).get('status'), 'scheduled');
const {
  getFirestore: clientFirestore,
  connectFirestoreEmulator,
  getDocFromServer,
} = await import('firebase/firestore');
const userDb = clientFirestore(app);
connectFirestoreEmulator(
  userDb,
  '127.0.0.1',
  Number(process.env.FIRESTORE_EMULATOR_HOST.split(':').pop()),
);
const { incrementUnreadForMessage } = await import('../functions/lib/unread.js');
const { createMatchForMutualConnect } = await import('../functions/lib/matchCreation.js');
const peerUid = 'b02-peer';
await seedCurrentConsent(db, peerUid);
const pairId = [user.uid, peerUid].sort().join('_');
const forward = db.doc('swipes/' + user.uid + '_' + peerUid);
const reverse = db.doc('swipes/' + peerUid + '_' + user.uid);
await forward.set({ fromUid: user.uid, toUid: peerUid, action: 'connect' });
const oldForward = await forward.get();
await forward.update({ action: 'skip' });
await reverse.set({ fromUid: peerUid, toUid: user.uid, action: 'connect' });
const deliverSwipe = (snap) =>
  createMatchForMutualConnect.run({ params: { swipeId: forward.id }, data: { after: snap } });
await deliverSwipe(oldForward);
const pair = db.doc('matches/' + pairId);
assert.equal((await pair.get()).exists, false);
console.log('PASS superseded connect event ignores reversed arrival order');

const preclaimToken = await user.getIdToken();
const readOwnEntitlement = () => getDocFromServer(doc(userDb, 'entitlements', user.uid));
await readOwnEntitlement();
const profileRef = doc(userDb, 'profiles', user.uid);
const profileData = {
  uid: user.uid,
  displayName: 'test',
  nativeLang: 'ja',
  targetLang: 'en',
  level: 'intermediate',
  learningGoal: 'daily_conversation',
  bio: 'hi',
  interests: [],
  availableTimes: [],
  isDiscoverable: true,
};
await setDoc(profileRef, profileData);
const entered = Promise.withResolvers();
const resume = Promise.withResolvers();
// Force an SDK transaction retry across a real worker claim. A queued normal
// write from the aborted attempt must not survive the second authorization read.
const { accountsAvailable } = await import('../functions/lib/accountAccess.js');
const observedNormal = Promise.withResolvers();
const sentinel = db.doc('matches/b02-retry/memberStates/' + user.uid);
let attempts = 0;
const applying = db.runTransaction(async (tx) => {
  if (++attempts > 1) await entered.promise;
  if (!(await accountsAvailable(db, tx, user.uid))) return;
  tx.set(sentinel, { unreadCount: 1 });
  observedNormal.resolve();
  throw Object.assign(new Error('retry across claim'), { code: 10 });
});
await observedNormal.promise;
const worker = processDeletion(
  user.uid,
  db,
  {
    now: () => dueTime,
    deleteAuth: async () => {},
    deletePrefix: async () => 0,
    observe: async (step) => {
      if (step === 'tokens') {
        entered.resolve();
        await resume.promise;
      }
    },
  },
  second.get('requestGeneration'),
);
await entered.promise;
try {
  await applying;
  assert.equal(attempts, 2);
  assert.equal((await sentinel.get()).exists, false);
  console.log('PASS Admin transaction retry rechecks real deletion claim');
  await forward.update({ action: 'connect' });
  await deliverSwipe(await forward.get());
  assert.equal((await pair.get()).exists, false);
  const chatId = 'b02-chat';
  await db.doc('matches/' + chatId).set({ memberUids: [peerUid, user.uid] });
  const msg = db.doc('matches/' + chatId + '/messages/b02');
  await msg.set({ fromUid: peerUid });
  const messageEvent = { params: { matchId: chatId, messageId: msg.id }, data: await msg.get() };
  await incrementUnreadForMessage.run(messageEvent);
  await incrementUnreadForMessage.run(messageEvent);
  assert.equal(
    (await db.doc('matches/' + chatId + '/memberStates/' + user.uid).get()).exists,
    false,
  );
  assert.equal(
    (await db.doc('notificationOutbox/message_received:' + chatId + ':b02:' + user.uid).get())
      .exists,
    false,
  );
  console.log(
    'PASS post-claim match, unread and outbox suppressed for delayed and duplicate deliveries',
  );

  assert.equal((await db.doc('profiles/' + user.uid).get()).get('isDiscoverable'), false);
  await assert.rejects(setDoc(profileRef, profileData), { code: 'permission-denied' });
  await assert.rejects(readOwnEntitlement(), { code: 'permission-denied' });
  assert.equal(await user.getIdToken(), preclaimToken);
  console.log('PASS same Auth emulator ID token loses personal read at claim');
  await assert.rejects(cancel({ generation: second.get('requestGeneration') }), {
    code: 'functions/failed-precondition',
  });
} finally {
  resume.resolve();
}
await worker;
await assert.rejects(submit({ generation: null }), { code: 'functions/failed-precondition' });
await ref.set({
  ...second.data(),
  status: 'cancelled',
  cancelledAt: new Date(),
  externalOperation: 'auth',
});
await assert.rejects(submit({ generation: second.get('requestGeneration') }), {
  code: 'functions/failed-precondition',
});
await ref.delete();
await assert.rejects(
  changeRequest(db, user.uid, false, null, { auth_time: 1000, iat: 1300 }, () => 1300001),
);
assert.equal((await ref.get()).exists, false);
// A legacy scheduled request without generation can be explicitly cancelled and resubmitted.
await ref.set({
  uid: user.uid,
  requestedBy: user.uid,
  requestId: user.uid,
  status: 'scheduled',
  scheduledFor: new Date(),
});
const legacy = await ref.get();
await cancel({ generation: null });
await submit({ generation: 'legacy-cancelled' });
await scheduleCreatedRequest({
  ref,
  createTime: legacy.createTime,
  updateTime: legacy.updateTime,
  get: () => 'requested',
});
await processDeletion(
  user.uid,
  db,
  { now: () => Date.now() + 30 * 86400000 },
  legacy.createTime.seconds + ':' + legacy.createTime.nanoseconds,
);
assert.equal((await ref.get()).get('status'), 'scheduled');
assert.match((await ref.get()).get('requestGeneration'), /^v2:/);
await ref.delete();
await getAuth().updateUser(user.uid, { disabled: true });
await assert.rejects(submit({ generation: null }), { code: 'functions/unauthenticated' });
assert.equal((await ref.get()).exists, false);
await deleteApp(app);
console.log(
  'PASS callable authorization, concurrent submit, cancellation, resubmission and stale generations',
);

// Exercise the actual server trigger for a completed legacy request.
const { reconcileDeletion } = await import('../functions/lib/accountDeletionFinalization.js');
const verification = db.doc('accountDeletionFinalizations/' + uid);
let verifiedSnapshot;
for (let attempt = 0; attempt < 40; attempt++) {
  verifiedSnapshot = await verification.get();
  if (verifiedSnapshot.get('status') === 'verification_blocked') break;
  await new Promise((resolve) => setTimeout(resolve, 250));
}
assert.equal(verifiedSnapshot.get('status'), 'verification_blocked');
for (const key of ['auth', 'tokens', 'profile', 'storage'])
  assert.equal(verifiedSnapshot.get('results.' + key), 'absent', key);
assert.equal(verifiedSnapshot.get('results.senderUid'), 'external_unknown');
const observedRequest = await req.get();
assert.equal(await reconcileDeletion(observedRequest), 'duplicate');
await getStorage()
  .bucket()
  .file('profilePhotos/' + uid + '/avatar.jpg')
  .save('late fixture');
const previousRun = verifiedSnapshot.get('runId');
assert.equal(await reconcileDeletion(observedRequest, previousRun), 'verification_blocked');
assert.equal((await verification.get()).get('results.storage'), 'present');
assert.equal(await reconcileDeletion(observedRequest, previousRun), 'state_changed');
await req.update({ updatedAt: new Date() });
assert.equal(await reconcileDeletion(observedRequest), 'state_changed');
const newer = await req.get();
assert.equal(await reconcileDeletion(newer), 'verification_blocked');
assert.equal((await verification.get()).get('results.storage'), 'present');
const oldRun = (await verification.get()).get('runId');
await req.update({
  lifecycleVersion: 2,
  requestGeneration: 'v2:00000000-0000-4000-8000-000000000001',
});
assert.equal(await reconcileDeletion(newer), 'generation_mismatch');
assert.equal((await verification.get()).get('runId'), oldRun);
console.log('PASS finalization trigger, observations, duplicate, late image and stale source');

// A paused reader cannot commit if another run owns the observation.
const { finishObservation } = await import('../functions/lib/accountDeletionFinalization.js');
const currentRequest = await req.get();
await verification.update({
  runId: 'replacement-run',
  status: 'pending_verification',
  generation: currentRequest.get('requestGeneration'),
  sourceVersion: currentRequest.updateTime,
});
assert.equal(
  await finishObservation(currentRequest, currentRequest.get('requestGeneration'), oldRun, {}),
  'state_changed',
);
assert.equal((await verification.get()).get('runId'), 'replacement-run');

for (const operation of ['auth', 'storage']) {
  const sample = db.doc('accountDeletionRequests/reserved-' + operation);
  const data = base({
    uid: sample.id,
    status: 'retryable_failed',
    externalOperation: operation,
    lifecycleVersion: 2,
    requestGeneration: 'v2:00000000-0000-4000-8000-000000000002',
  });
  await sample.set(data);
  assert.equal(await reconcileDeletion(await sample.get()), 'verification_blocked');
  const outcome = await db.doc('accountDeletionFinalizations/' + sample.id).get();
  assert.equal(outcome.get('results.' + operation + 'Reservation'), 'external_unknown');
  assert.equal((await sample.get()).get('externalOperation'), operation);
}
