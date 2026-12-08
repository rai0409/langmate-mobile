import assert from 'node:assert/strict';
import {
  backoffMs,
  canClaimDeletion as canClaimSnapshot,
  deleteProfilePhotos,
  MAX_ATTEMPTS,
} from '../lib/accountDeletionProcessor.js';
import { Timestamp } from 'firebase-admin/firestore';
const stamp = (value) => Timestamp.fromMillis(value);
function canClaimDeletion(input, now) {
  const data = { uid: 'test', requestId: 'test', requestedBy: 'test', ...input };
  return canClaimSnapshot(
    {
      exists: true,
      id: 'test',
      createTime: new Timestamp(1, 2),
      data: () => data,
      get: (k) => data[k],
    },
    now,
  );
}
assert.equal(backoffMs(1), 30000);
assert.equal(backoffMs(99), 3600000);
assert.equal(MAX_ATTEMPTS, 5);
assert.equal(canClaimDeletion({ status: 'completed' }), false);
assert.equal(canClaimDeletion({ status: 'cancelled' }), false);
assert.equal(
  canClaimDeletion({ status: 'scheduled', nextAttemptAt: { toMillis: () => 0 } }),
  false,
);

const time = 1000;

const owned = {
  scheduledFor: stamp(0),
  status: 'processing',
  externalOperation: null,
  requestGeneration: '1:2',
  leaseOwner: 'unique-worker',
  attemptCount: 1,
  processingStartedAt: stamp(0),
  leaseExpiresAt: stamp(time),
};
assert.equal(canClaimDeletion(owned, time - 1), false);
assert.equal(canClaimDeletion(owned, time), true);
assert.equal(canClaimDeletion(owned, time + 1), true);
for (const externalOperation of ['auth', 'storage']) {
  assert.equal(canClaimDeletion({ ...owned, externalOperation }, time + 1), false);
}
for (const doc of [
  { status: 'requested' },
  { status: 'pending' },
  { status: 'failed' },
  { status: 'unknown' },
  { status: 'scheduled' },
  { status: 'scheduled', nextAttemptAt: 'malformed' },
  { status: 'scheduled', scheduledFor: stamp(time), leaseExpiresAt: stamp(time) },
  { status: 'scheduled', scheduledFor: stamp(time + 1), nextAttemptAt: stamp(time - 1) },
  { status: 'retryable_failed', nextAttemptAt: stamp(0) },
  { ...owned, status: 'retryable_failed', nextAttemptAt: stamp(0) },
  { ...owned, leaseOwner: 'worker' },
  { ...owned, externalOperation: undefined },
  { ...owned, cancelledAt: stamp(0) },
  { ...owned, requestGeneration: undefined },
  { ...owned, leaseExpiresAt: null },
  { ...owned, attemptCount: 5 },
])
  assert.equal(canClaimDeletion(doc, time), false);
assert.equal(canClaimDeletion({ status: 'scheduled', scheduledFor: stamp(time) }, time), true);
// Model a replacement at the same Storage path after listing. Check the exact
// precondition sent to Storage independently of the emulator's implementation.
let currentPhoto = '9007199254740993';
let deletes = 0;
// Exercise the same environment boundary as the real helper with a memory-only bucket.
Object.assign(process.env, {
  PAIRCHI_ENV: 'development',
  GCLOUD_PROJECT: 'demo-langmate',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
});
const bucket = {
  name: 'demo-langmate.appspot.com',
  async getFiles({ prefix }) {
    assert.equal(prefix, 'profilePhotos/test-user/');
    return [
      [
        {
          name: 'profilePhotos/test-user/avatar.jpg',
          metadata: { generation: currentPhoto },
          async delete(options) {
            deletes++;
            assert.equal(options.ignoreNotFound, true);
            if (options.ifGenerationMatch && options.ifGenerationMatch !== currentPhoto)
              throw new Error('generation mismatch');
            currentPhoto = null;
          },
        },
      ],
    ];
  },
};
await assert.rejects(
  deleteProfilePhotos(
    'test-user',
    async () => {
      currentPhoto = '42';
    },
    bucket,
  ),
  /generation mismatch/,
);
await assert.rejects(
  deleteProfilePhotos(
    'test-user',
    async () => {
      throw new Error('lease expired');
    },
    bucket,
  ),
  /lease expired/,
);
assert.equal(currentPhoto, '42');
assert.equal(deletes, 1);
console.log('PASS account deletion unit tests');

const { requireRecentAuth } = await import('../lib/accountDeletionLifecycle.js');
const authSecond = 10000;
for (const age of [0, 299999, 300000])
  requireRecentAuth({ auth_time: authSecond, iat: authSecond + 300 }, authSecond * 1000 + age);
for (const value of [undefined, null, '10000', NaN, Infinity, 0, -1, 10000.1, 10001])
  assert.throws(() => requireRecentAuth({ auth_time: value }, authSecond * 1000));
assert.throws(() =>
  requireRecentAuth({ auth_time: authSecond, iat: authSecond + 300 }, authSecond * 1000 + 300001),
);

const { inspectPages, inspectAuth, finalizationReasons, completionNotificationEligible } =
  await import('../lib/accountDeletionFinalization.js');
for (const code of ['auth/insufficient-permission', 'app/network-error', 'auth/user-not-found']) {
  const observation = await inspectAuth(async () => {
    throw { code };
  });
  assert.equal(observation, code === 'auth/user-not-found' ? 'absent' : 'read_failed');
}
assert.equal(await inspectAuth(async () => ({})), 'identity_unknown');
for (const outcome of [
  'absent',
  'present',
  'read_failed',
  'partial_read_failed',
  'limit_reached',
]) {
  let calls = 0;
  const actual = await inspectPages(
    async (cursor) => {
      calls++;
      if (outcome === 'read_failed' || (cursor && outcome === 'partial_read_failed')) throw Error();
      if (outcome === 'limit_reached' || !cursor) return { items: [], next: 'cursor' };
      return { items: outcome === 'present' ? ['late generation'] : [] };
    },
    () => 'present',
  );
  assert.equal(actual, outcome);
  assert.ok(calls <= 50);
  const reasons = finalizationReasons({ storage: actual });
  assert.ok(reasons.includes('policy_unapproved'));
  assert.ok(reasons.includes('operational_evidence_missing'));
  assert.equal(reasons.includes('storage_' + outcome), outcome !== 'absent');
}
for (const state of [
  'unverified',
  'pending_verification',
  'verification_blocked',
  'verified',
  true,
])
  assert.equal(completionNotificationEligible(state), false);
console.log('PASS finalization pagination, identity, missing evidence and notification refusal');
