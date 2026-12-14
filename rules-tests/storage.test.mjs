import { doc, setDoc, deleteDoc } from 'firebase/firestore';
import { readFileSync } from 'node:fs';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import { deleteObject, getBytes, ref, uploadBytes, uploadBytesResumable } from 'firebase/storage';

const ALICE = 'alice';
const BOB = 'bob';
const path = (uid = ALICE) => `profilePhotos/${uid}/avatar.jpg`;
const bytes = (size = 1) => new Uint8Array(size);
const jpeg = () => ({ contentType: 'image/jpeg', customMetadata: {} });
if (
  process.env.PAIRCHI_ENV !== 'development' ||
  process.env.GCLOUD_PROJECT !== 'demo-pairchi-storage-rules' ||
  process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8080' ||
  process.env.FIREBASE_STORAGE_EMULATOR_HOST !== '127.0.0.1:9199'
)
  throw new Error('Rules fixtures require the dedicated local test project.');
const testEnv = await initializeTestEnvironment({
  projectId: 'demo-pairchi-storage-rules',
  firestore: { host: '127.0.0.1', port: 8080 },
  storage: { host: '127.0.0.1', port: 9199, rules: readFileSync('storage.rules', 'utf8') },
});
const storage = (uid) => testEnv.authenticatedContext(uid).storage();
const anonymous = () => testEnv.unauthenticatedContext().storage();
async function seed(target = path()) {
  await testEnv.withSecurityRulesDisabled(async (context) =>
    uploadBytes(ref(context.storage(), target), bytes(), jpeg()),
  );
}
async function check(name, promise, allowed) {
  await (allowed ? assertSucceeds(promise) : assertFails(promise));
  console.log(`PASS ${name}`);
}

await check(
  'unaccepted avatar upload denied',
  uploadBytes(ref(storage(ALICE), path()), bytes(), jpeg()),
  false,
);
await testEnv.withSecurityRulesDisabled(async (context) => {
  const version = 'ja-2026-12-14-draft1';
  for (const uid of [ALICE, BOB])
    await setDoc(doc(context.firestore(), 'policyReceipts', uid, 'versions', version), {
      version,
      uid,
      adult: true,
      status: 'draft',
      acceptedAt: new Date(),
      hash: '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c',
    });
});
await check('unauthenticated read denied', getBytes(ref(anonymous(), path())), false);
await check(
  'unauthenticated upload denied',
  uploadBytes(ref(anonymous(), path()), bytes(), jpeg()),
  false,
);
await check(
  'owner avatar create allowed',
  uploadBytes(ref(storage(ALICE), path()), bytes(), jpeg()),
  true,
);
await check(
  'owner update allowed',
  uploadBytes(ref(storage(ALICE), path()), bytes(2), jpeg()),
  true,
);
await check('owner read allowed', getBytes(ref(storage(ALICE), path())), true);
await check('other authenticated read allowed', getBytes(ref(storage(BOB), path())), true);
await check('owner delete allowed', deleteObject(ref(storage(ALICE), path())), true);
await seed();
await check('other upload denied', uploadBytes(ref(storage(BOB), path()), bytes(), jpeg()), false);
await check('other update denied', uploadBytes(ref(storage(BOB), path()), bytes(2), jpeg()), false);
await check('other delete denied', deleteObject(ref(storage(BOB), path())), false);
await check(
  'unexpected filename denied',
  uploadBytes(ref(storage(ALICE), 'profilePhotos/alice/photo.jpg'), bytes(), jpeg()),
  false,
);
await check(
  'nested path denied',
  uploadBytes(ref(storage(ALICE), 'profilePhotos/alice/nested/avatar.jpg'), bytes(), jpeg()),
  false,
);
await check(
  'invalid MIME denied',
  uploadBytes(ref(storage(ALICE), path()), bytes(), { contentType: 'image/png' }),
  false,
);
await check(
  'oversized upload denied',
  uploadBytes(ref(storage(ALICE), path()), bytes(5 * 1024 * 1024 + 1), jpeg()),
  false,
);
await check(
  'size limit allowed',
  uploadBytes(ref(storage(ALICE), path()), bytes(5 * 1024 * 1024), jpeg()),
  true,
);
await check(
  'unknown path denied',
  uploadBytes(ref(storage(ALICE), 'other/alice/avatar.jpg'), bytes(), jpeg()),
  false,
);
await check(
  'UID prefix bypass denied',
  uploadBytes(ref(storage(ALICE), 'profilePhotos/alice-2/avatar.jpg'), bytes(), jpeg()),
  false,
);
await check(
  'missing content type denied',
  uploadBytes(ref(storage(ALICE), path()), bytes(), {}),
  false,
);
await check(
  'zero-byte upload denied',
  uploadBytes(ref(storage(ALICE), path()), bytes(0), jpeg()),
  false,
);
await seed();
await check(
  'overwrite MIME revalidated',
  uploadBytes(ref(storage(ALICE), path()), bytes(), { contentType: 'image/png' }),
  false,
);
await check(
  'overwrite size revalidated',
  uploadBytes(ref(storage(ALICE), path()), bytes(5 * 1024 * 1024 + 1), jpeg()),
  false,
);
for (const [status, allowed] of [
  ['scheduled', true],
  ['processing', false],
  ['cancelled', true],
  ['completed', false],
]) {
  await testEnv.withSecurityRulesDisabled((ctx) =>
    setDoc(doc(ctx.firestore(), 'accountDeletionRequests', ALICE), {
      uid: ALICE,
      requestId: ALICE,
      requestedBy: ALICE,
      scheduledFor: new Date(),
      status,
      ...(status === 'cancelled' ? { cancelledAt: new Date() } : {}),
    }),
  );
  await check(
    status + ' avatar upload',
    uploadBytes(ref(storage(ALICE), path()), bytes(), jpeg()),
    allowed,
  );
}
// Pause a live SDK resumable transfer between chunks. The emulator result is
// observational: production resumable-session and download-token behavior need staging.
const resetRequest = () =>
  testEnv.withSecurityRulesDisabled((ctx) =>
    deleteDoc(doc(ctx.firestore(), 'accountDeletionRequests', ALICE)),
  );
await resetRequest();
const race = uploadBytesResumable(ref(storage(ALICE), path()), bytes(4 * 1024 * 1024), jpeg());
let crossedClaim = false;
let transition;
race.on('state_changed', (snap) => {
  if (
    transition ||
    snap.bytesTransferred <= 0 ||
    snap.bytesTransferred >= snap.totalBytes ||
    !race.pause()
  )
    return;
  transition = testEnv
    .withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'accountDeletionRequests', ALICE), {
        uid: ALICE,
        status: 'processing',
      });
      await deleteObject(ref(ctx.storage(), path()));
      crossedClaim = true;
    })
    .finally(() => race.resume());
});
try {
  await race;
} catch (error) {
  if (error.code !== 'storage/unauthorized') throw error;
}
await transition;
if (crossedClaim) {
  let orphan = false;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    try {
      await getBytes(ref(ctx.storage(), path()));
      orphan = true;
    } catch (error) {
      if (error.code === 'storage/object-not-found') return;
      throw error;
    }
  });
  if (orphan) throw new Error('resumable upload recreated a deleted avatar');
  console.log('OBSERVED resumable upload after processing transition; residual object=' + orphan);
} else throw new Error('Emulator did not exercise the intermediate resumable transfer');

await resetRequest();
await testEnv.withSecurityRulesDisabled(async (ctx) => {
  await uploadBytes(ref(ctx.storage(), path()), bytes(10), jpeg());
  await setDoc(doc(ctx.firestore(), 'userModerationStatus', ALICE), {
    uid: ALICE,
    action: 'ban',
    generation: 1,
    effectiveAt: new Date(0),
    revoked: false,
    until: null,
  });
});
await assertFails(getBytes(ref(storage(BOB), path())));
await assertFails(uploadBytes(ref(storage(ALICE), path()), bytes(10), jpeg()));
console.log('PASS T46 moderated avatar read and write denied');
await testEnv.cleanup();
