import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runFirebaseDeployPreflight } from './firebase_deploy_preflight.mjs';
import {
  runFirebaseStagingDeploy,
  STAGING_DEPLOY_CONFIRMATION_TOKEN,
  STAGING_PREREQUISITES_CONFIRMATION_TOKEN,
} from './firebase_deploy_staging.mjs';

const load = createRequire(new URL('../functions/package.json', import.meta.url));
const { validReceipt } = load('./lib/policy');
const { localRuntime } = load('./lib/config/isolation');
const { Timestamp } = load('firebase-admin/firestore');

test('ENV-01 unregistered aliases stop real preflight before identity reads and CLI calls', () => {
  const projects = { staging: 'fixture-stage', production: 'fixture-prod' };
  const env = {
    PAIRCHI_ENV: 'staging',
    GCLOUD_PROJECT: projects.staging,
    CONFIRM_STAGING_DEPLOY: STAGING_DEPLOY_CONFIRMATION_TOKEN,
    CONFIRM_STAGING_FIREBASE_PREREQUISITES: STAGING_PREREQUISITES_CONFIRMATION_TOKEN,
  };
  const observed = [];
  const run = (command) => observed.push(command);
  const dependencies = {
    env,
    run,
    exists: (path) => path === '.firebaserc',
    readFile(path) {
      observed.push(path);
      return JSON.stringify({ projects });
    },
  };
  assert.throws(
    () =>
      runFirebaseStagingDeploy({
        env,
        run,
        log: () => observed.push('success'),
        preflight: (target) => runFirebaseDeployPreflight(target, dependencies),
      }),
    /target is not an approved isolated staging project/,
  );
  assert.deepEqual(observed, ['.firebaserc']);
  assert.throws(
    () => runFirebaseDeployPreflight('production', dependencies),
    /production deployment is disabled/,
  );
  assert.deepEqual(observed, ['.firebaserc']);
});

test('ENV-02 local worker accepts matching bucket formats only with exact loopback services', () => {
  const local = {
    PAIRCHI_ENV: 'development',
    GCLOUD_PROJECT: 'demo-langmate',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
    STORAGE_EMULATOR_HOST: 'http://127.0.0.1:9199',
  };
  const config = (storageBucket) => JSON.stringify({ projectId: 'demo-langmate', storageBucket });
  for (const suffix of ['appspot.com', 'firebasestorage.app']) {
    assert.equal(
      localRuntime({
        ...local,
        FIREBASE_CONFIG: config('demo-langmate.' + suffix),
      }),
      true,
    );
    assert.equal(
      localRuntime({
        ...local,
        FIREBASE_CONFIG: config('demo-other.' + suffix),
      }),
      false,
    );
  }
  for (const replacement of [
    { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8081' },
    { FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9199' },
    { FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9099' },
    { FIREBASE_DATABASE_EMULATOR_HOST: '127.0.0.1:9000' },
  ])
    assert.equal(localRuntime({ ...local, ...replacement }), false, Object.keys(replacement)[0]);
});

test('AUTH-01 stored consent must bind member, age, document and server timestamp', () => {
  // Pin to the same decision table used for Rules reads, independently of policy.ts.
  const valid = {
    uid: 'tqMember',
    version: 'ja-2026-12-14-draft1',
    hash: '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c',
    status: 'draft',
    adult: true,
    acceptedAt: Timestamp.fromMillis(1800000000000),
  };
  assert.equal(validReceipt(valid, valid.uid), true);
  assert.equal(validReceipt(undefined, valid.uid), false);
  for (const change of [
    { uid: 'differentMember' },
    { adult: 1 },
    { adult: false },
    { hash: 'old' },
    { version: 'old' },
    { status: 'revoked' },
    { acceptedAt: valid.acceptedAt.toMillis() },
  ])
    assert.equal(validReceipt({ ...valid, ...change }, valid.uid), false, Object.keys(change)[0]);
});
