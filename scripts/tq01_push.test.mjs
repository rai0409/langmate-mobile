import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  externalDeliveryEvidence,
  interruptedDelivery,
} from '../functions/lib/notificationOutbox.js';

test('PUSH-01 local dispatch only selects fake with the full emulator tuple', () => {
  const env = {
    PAIRCHI_ENV: 'development',
    GCLOUD_PROJECT: 'demo-langmate',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
    PUSH_PROVIDER: 'fake',
  };
  // No SDK initialization, provider send or network request.
  const script = `
 const {getPushProvider}=require('./functions/lib/push/factory');
 const {FakePushProvider}=require('./functions/lib/push/fakeProvider');
 const instance=getPushProvider();
 process.stdout.write(instance===null?'closed':instance instanceof FakePushProvider?'fake':'unexpected');
 `;
  for (const [change, result] of [
    [{}, 'fake'],
    [{ PUSH_PROVIDER: 'expo' }, 'closed'],
    [{ PUSH_PROVIDER: '' }, 'closed'],
    [{ PAIRCHI_ENV: 'staging' }, 'closed'],
    [{ FIRESTORE_EMULATOR_HOST: '' }, 'closed'],
    [{ GCLOUD_PROJECT: 'demo-other' }, 'closed'],
  ]) {
    const child = spawnSync(process.execPath, ['-e', script], {
      env: { ...env, ...change },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(child.status, 0);
    assert.equal(child.stdout, result, JSON.stringify(change));
  }
});

test('PUSH-02 confirmed and stopped devices do not hide a second unknown receipt after erasure', () => {
  const mixed = {
    status: 'sent',
    receiptStatus: 'confirmed',
    devices: [
      { state: 'accepted', ticketId: 'first' },
      { state: 'skipped' },
      { state: 'accepted', ticketId: 'last' },
    ],
    receiptResults: { first: 'confirmed' },
  };
  const prior = structuredClone(mixed);
  const evidence = externalDeliveryEvidence(mixed);
  assert.deepEqual(mixed, prior);
  assert.deepEqual(evidence, { version: 1, accepted: true, uncertain: true, stopped: true });
  assert.deepEqual(
    externalDeliveryEvidence({ externalDelivery: { ...evidence, details: 'synthetic' } }),
    evidence,
  );
  assert.deepEqual(
    externalDeliveryEvidence({
      ...mixed,
      receiptResults: { first: 'confirmed', last: 'confirmed' },
    }),
    { version: 1, accepted: true, uncertain: false, stopped: true },
  );
  for (const phase of ['claimed', 'sending', undefined]) {
    const decision = interruptedDelivery('processing', phase);
    assert.deepEqual(
      decision,
      phase === 'claimed'
        ? { status: 'skipped', terminalReason: 'account_unavailable', leaseExpiresAt: null }
        : {
            status: 'delivery_unknown',
            terminalReason: 'provider_acceptance_unknown',
            leaseExpiresAt: null,
          },
    );
  }
});
