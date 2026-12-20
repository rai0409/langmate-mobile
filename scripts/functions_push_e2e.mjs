import { seedCurrentConsent } from './consent_fixture.mjs';
import { localRuntime } from '../functions/lib/config/isolation.js';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { FakePushProvider } from '../functions/lib/push/fakeProvider.js';
import { processOutboxById, processReceipts } from '../functions/lib/pushProcessor.js';

const requireFunctions = createRequire(new URL('../functions/package.json', import.meta.url));
const { applicationDefault, initializeApp } = requireFunctions('firebase-admin/app');
const { getFirestore } = requireFunctions('firebase-admin/firestore');

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('FIRESTORE_EMULATOR_HOST is required');
if (!localRuntime()) throw new Error('Synthetic data requires the isolated emulator suite.');

initializeApp({ credential: applicationDefault(), projectId: 'demo-langmate' });
const db = getFirestore();
const recipient = 'functions-push-recipient';
await seedCurrentConsent(db, 'functions-push-sender', recipient, 'no-token-user');
const base = (id, retryCount = 0) => ({
  type: 'message_received',
  matchId: 'functions-push-match',
  messageId: id,
  senderUid: 'functions-push-sender',
  recipientUid: recipient,
  idempotencyKey: `message_received:functions-push-match:${id}:${recipient}`,
  status: 'pending',
  retryCount,
  nextAttemptAt: new Date(Date.now() - 1000),
  createdAt: new Date(),
});
const fixture = (id, uid = recipient) =>
  db.collection('notificationOutbox').doc(`message_received:functions-push-match:${id}:${uid}`);
async function seedSource(value) {
  await db
    .doc('matches/' + value.matchId)
    .set({ memberUids: [value.senderUid, value.recipientUid] });
  await db
    .doc('matches/' + value.matchId + '/messages/' + value.messageId)
    .set({ fromUid: value.senderUid, sentAt: new Date() });
}
const waitFor = async (ref, predicate) => {
  for (let i = 0; i < 40; i += 1) {
    const snap = await ref.get();
    if (predicate(snap.data() ?? {})) return snap.data();
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${ref.path}`);
};
const prepareManual = async (ref, value) => {
  await ref.set({ ...value, status: 'processing', leaseExpiresAt: new Date(Date.now() + 60_000) });
  await seedSource(value);
  // The create trigger sees an active processing lease and exits. Only after
  // that invocation has had a chance to read do we enable a due retry for the
  // explicit in-process provider injection below; we never expose pending.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await ref.update({
    status: 'retryable_failed',
    leaseExpiresAt: new Date(Date.now() - 1),
    nextAttemptAt: new Date(Date.now() - 1),
  });
};
await db.doc(`users/${recipient}/pushTokens/device-a`).set({
  uid: recipient,
  token: 'ExponentPushToken[e2e-a]',
  platform: 'ios',
  deviceId: 'device-a',
  enabled: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  lastSeenAt: new Date(),
  invalidatedAt: null,
  invalidReason: null,
});
await db.doc(`users/${recipient}/pushTokens/device-b`).set({
  uid: recipient,
  token: 'ExponentPushToken[e2e-b]',
  platform: 'android',
  deviceId: 'device-b',
  enabled: false,
  createdAt: new Date(),
  updatedAt: new Date(),
  lastSeenAt: new Date(),
  invalidatedAt: null,
  invalidReason: null,
});
const success = fixture('success');
await seedSource(base('success'));
const sent = await waitFor(success, (value) => value.status === 'sent');
if (sent.ticketIds.length !== 1 || sent.receiptStatus !== 'pending')
  throw new Error('expected one enabled token ticket');
await success.set({ check: 'rewrite' }, { merge: true });
await new Promise((r) => setTimeout(r, 800));
if ((await success.get()).data().ticketIds.length !== 1)
  throw new Error('rewrite duplicated delivery');
await processReceipts(db, new FakePushProvider('success'));
if ((await success.get()).data().receiptStatus !== 'confirmed')
  throw new Error('receipt was not confirmed');
const retry = fixture('retry');
await prepareManual(retry, base('retry'));
await processOutboxById(db, retry.id, new FakePushProvider('retryable'));
if ((await retry.get()).data().status !== 'retryable_failed')
  throw new Error('retryable failure did not schedule retry');
const exhausted = fixture('exhausted');
const registration = await db.doc(`users/${recipient}/pushTokens/device-a`).get();
await prepareManual(exhausted, {
  ...base('exhausted', 4),
  devices: [
    {
      tokenId: 'device-a',
      generation: registration.updateTime,
      state: 'retryable_failed',
      attempt: 4,
      attemptId: 'previous',
    },
  ],
});
await processOutboxById(db, exhausted.id, new FakePushProvider('retryable'));
if ((await exhausted.get()).data().status !== 'permanently_failed')
  throw new Error('retry limit did not terminate');
const invalid = fixture('invalid');
await prepareManual(invalid, base('invalid'));
await processOutboxById(db, invalid.id, new FakePushProvider('invalid'));
if ((await db.doc(`users/${recipient}/pushTokens/device-a`).get()).data().enabled !== false)
  throw new Error('invalid token was not disabled');
const noTokens = fixture('none', 'no-token-user');
await prepareManual(noTokens, {
  ...base('none'),
  recipientUid: 'no-token-user',
  idempotencyKey: noTokens.id,
});
await processOutboxById(db, noTokens.id, new FakePushProvider('success'));
if ((await noTokens.get()).data().status !== 'skipped')
  throw new Error('missing tokens did not skip');
await db.doc(`users/${recipient}/pushTokens/device-a`).update({ enabled: true });
const receiptInvalid = fixture('receipt-invalid');
await prepareManual(receiptInvalid, base('receipt-invalid'));
await processOutboxById(db, receiptInvalid.id, new FakePushProvider('success'));
await processReceipts(db, new FakePushProvider('receipt-invalid'));
if ((await db.doc(`users/${recipient}/pushTokens/device-a`).get()).data().enabled !== false)
  throw new Error('receipt invalid token was not disabled');
console.log('PASS functions push E2E');
// The fake provider holds its response while a trusted processing transition commits.
const inFlight = fixture('claim-race');
await prepareManual(inFlight, base('claim-race'));
const device = db.doc(`users/${recipient}/pushTokens/device-a`);
await device.update({ enabled: true });
const started = Promise.withResolvers();
const release = Promise.withResolvers();
const fake = new FakePushProvider('invalid');
const sending = processOutboxById(db, inFlight.id, {
  name: fake.name,
  sendPushBatch: async (...args) => {
    started.resolve();
    await release.promise;
    return fake.sendPushBatch(...args);
  },
});
await started.promise;
try {
  await db
    .doc('accountDeletionRequests/' + recipient)
    .set({ uid: recipient, status: 'processing' });
  await inFlight.update({ status: 'skipped', terminalReason: 'account_deleted' });
} finally {
  release.resolve();
}
await sending;
if (!(await device.get()).get('enabled') || (await inFlight.get()).get('status') !== 'skipped')
  throw new Error('late delivery changed held recipient');
console.log('PASS in-flight provider response cannot write token or resurrect skipped outbox');

await db.doc('accountDeletionRequests/' + recipient).delete();
for (const actor of [base('probe').senderUid, recipient]) {
  const ref = fixture('pre-send-' + actor);
  const request = db.doc('accountDeletionRequests/' + actor);
  await prepareManual(ref, base(ref.id.split(':')[2]));
  let sends = 0;
  const provider = {
    name: 'fake',
    sendPushBatch: async () => {
      sends++;
      return [];
    },
  };
  await processOutboxById(db, ref.id, provider, async () => {
    await request.set({ uid: actor, status: 'processing' });
  });
  assert.equal(sends, 0);
  assert.equal((await ref.get()).get('status'), 'skipped');
  await request.delete();
  console.log('PASS pre-send retirement ' + actor);
}
for (const replacementStatus of [null, 'processing', 'sent']) {
  const ref = fixture('provider-race-' + replacementStatus);
  const request = db.doc('accountDeletionRequests/' + base('probe').senderUid);
  await prepareManual(ref, base(ref.id.split(':')[2]));
  let sends = 0;
  const provider = {
    name: 'fake',
    sendPushBatch: async () => {
      sends++;
      await request.set({ status: 'processing' });
      if (replacementStatus)
        await ref.update({ deliveryAttemptId: 'replacement', status: replacementStatus });
      throw new Error('lost provider response');
    },
  };
  await processOutboxById(db, ref.id, provider);
  const result = await ref.get();
  assert.equal(result.get('status'), replacementStatus ?? 'delivery_unknown');
  if (replacementStatus) assert.equal(result.get('deliveryAttemptId'), 'replacement');
  await request.delete();
  await processOutboxById(db, ref.id, provider);
  assert.equal(sends, 1);
  console.log('PASS uncertain acceptance and attempt fencing replacement=' + replacementStatus);
}
