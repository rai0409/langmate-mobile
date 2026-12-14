import assert from 'node:assert/strict';
import { localRuntime } from '../functions/lib/config/isolation.js';
import {
  processDeletion,
  scheduleCreatedRequest,
  deleteProfilePhotos,
  processDueRequests,
} from '../functions/lib/accountDeletionProcessor.js';
import { processReceipts, processOutboxById } from '../functions/lib/pushProcessor.js';
import { getPushProvider } from '../functions/lib/push/factory.js';
const env = {
  PAIRCHI_ENV: 'development',
  GCLOUD_PROJECT: 'demo-langmate',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
};
assert.equal(localRuntime(env), true);
for (const key of Object.keys(env))
  assert.equal(localRuntime({ ...env, [key]: undefined }), false, key);
for (const override of [
  { PAIRCHI_ENV: 'production' },
  { FIREBASE_CONFIG: '{' },
  { FIREBASE_CONFIG: '{"projectId":"other"}' },
  { GOOGLE_CLOUD_PROJECT: 'other' },
  { K_SERVICE: 'worker' },
  { GOOGLE_APPLICATION_CREDENTIALS: 'file' },
  { STORAGE_EMULATOR_HOST: 'https://storage.googleapis.com' },
])
  assert.equal(localRuntime({ ...env, ...override }), false);
process.env.PAIRCHI_ENV = 'staging';
assert.equal(getPushProvider(), null);
const db = new Proxy(
  {},
  {
    get() {
      throw new Error('Stopped dispatch touched Firestore');
    },
  },
);
await processDueRequests(db);
await processDeletion('synthetic', db);
await scheduleCreatedRequest(db);
await assert.rejects(
  deleteProfilePhotos('synthetic', async () => {}, db),
  /disabled/,
);
await processReceipts(db);
await processOutboxById(db, 'synthetic');
console.log('PASS runtime identity, endpoint consistency and stopped dispatch');

const { createRequire } = await import('node:module');
const { readFileSync } = await import('node:fs');
const { runInNewContext } = await import('node:vm');
const require = createRequire(import.meta.url);
const ts = require('typescript');
const configure = require('../app.config.js');
const base = require('../app.json').expo;
const sdkSource = ts.transpileModule(readFileSync('src/firebase/config.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;
function client(
  environment,
  fields = {},
  buildTarget = environment,
  realSdk = false,
  platform = 'web',
  adjust = () => {},
) {
  if (buildTarget) process.env.EXPO_PUBLIC_APP_ENV = buildTarget;
  else delete process.env.EXPO_PUBLIC_APP_ENV;
  const config = configure({ config: base });
  adjust(config);
  const exports = {};
  const calls = [];
  const app = {};
  function load(id) {
    if (id.endsWith('/development-firebase.json'))
      return require('../config/development-firebase.json');
    if (id === 'expo-constants') return { expoConfig: config };
    if (id === 'react-native') return { Platform: { OS: platform } };
    if (id.startsWith('@react-native')) return {};
    if (realSdk) return require(id);
    return new Proxy(
      {},
      {
        get(_, key) {
          if (key === '__esModule') return true;
          return (...args) => {
            calls.push([key, ...args]);
            return app;
          };
        },
      },
    );
  }
  runInNewContext(sdkSource, {
    process: { env: { EXPO_PUBLIC_APP_ENV: environment, ...fields } },
    exports,
    require: load,
  });
  return { error: exports.getFirebaseConfigurationError(), calls, services: exports };
}
const { services } = client('development', {}, 'development', true);
assert.equal(services.auth.emulatorConfig.host, '127.0.0.1');
assert.equal(services.auth.emulatorConfig.port, 9099);
assert.equal(services.db._getSettings().host, '127.0.0.1:8080');
assert.equal(services.storage.host, '127.0.0.1:9199');
const fn = require('firebase/functions').getFunctions(services.firebaseApp, 'asia-northeast1');
assert.match(
  fn._url('requestAccountDeletion'),
  /^http:\/\/127\.0\.0\.1:5001\/demo-langmate\/asia-northeast1\//,
);
const requestedUrls = [];
fn.fetchImpl = async (url) => {
  requestedUrls.push(url);
  throw new Error('Emulator offline');
};
await assert.rejects(require('firebase/functions').httpsCallable(fn, 'requestAccountDeletion')({}));
assert.deepEqual(requestedUrls, [
  'http://127.0.0.1:5001/demo-langmate/asia-northeast1/requestAccountDeletion',
]);
await require('firebase/app').deleteApp(services.firebaseApp);
assert.equal(client('local').error, null);
const dev = client('development');
assert.equal(dev.error, null);
assert.deepEqual(
  dev.calls.filter(([name]) => name.startsWith('connect')).map(([name]) => name),
  [
    'connectAuthEmulator',
    'connectFirestoreEmulator',
    'connectStorageEmulator',
    'connectFunctionsEmulator',
  ],
);
for (const args of [
  [undefined],
  ['other', {}, 'development'],
  ['production'],
  ['staging'],
  ['development', { EXPO_PUBLIC_FIREBASE_PROJECT_ID: 'other' }],
  ['development', { EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET: 'other' }],
  ['development', { EXPO_PUBLIC_EMULATOR_HOST: 'example.org' }],
  ['development', {}, 'production'],
]) {
  const invalid = client(...args);
  assert.ok(invalid.error);
  assert.equal(invalid.calls.length, 0);
}
// babel-preset-expo removes both native sections from public Web manifests.
function webManifest(config) {
  delete config.ios;
  delete config.android;
}
function developmentClient(platform, adjust) {
  return client('development', {}, 'development', false, platform, adjust);
}
assert.equal(developmentClient('web', webManifest).error, null);
for (const platform of ['ios', 'android']) {
  assert.equal(developmentClient(platform).error, null);
  assert.ok(developmentClient(platform, webManifest).error);
}
for (const adjust of [
  (c) => delete c.ios,
  (c) => (c.android.package = 'other'),
  ...['name', 'scheme', 'slug'].map((key) => (c) => {
    webManifest(c);
    c[key] = 'other';
  }),
  (c) => {
    webManifest(c);
    c.extra.eas = { projectId: 'other' };
  },
  (c) => {
    webManifest(c);
    c.extra.environment = 'staging';
  },
]) {
  const result = developmentClient('web', adjust);
  assert.ok(result.error);
  assert.equal(result.calls.length, 0);
}
console.log('PASS Web manifest identity and native requirements');
const ids = [];
for (const env of ['development', 'staging', 'production']) {
  process.env.EXPO_PUBLIC_APP_ENV = env;
  const config = configure({ config: base });
  assert.equal(config.updates.enabled, false);
  assert.equal(config.extra.eas, undefined);
  ids.push(config.android.package);
  assert.equal(config.ios.bundleIdentifier, config.android.package);
}
assert.equal(new Set(ids).size, 3);
process.env.EXPO_PUBLIC_APP_ENV = 'development';
process.env.EXPO_PUBLIC_PROJECT_ROOT = process.cwd();
assert.doesNotThrow(() => configure({ config: base }));
process.env.EXPO_PUBLIC_PROJECT_ROOT += '/other';
assert.throws(() => configure({ config: base }));
process.env.EXPO_PUBLIC_PROJECT_ROOT = process.cwd();
for (const target of ['staging', 'production']) {
  process.env.EXPO_PUBLIC_APP_ENV = target;
  assert.throws(() => configure({ config: base }));
}
delete process.env.EXPO_PUBLIC_PROJECT_ROOT;
process.env.EXPO_PUBLIC_SERVER_SECRET = 'synthetic';
assert.throws(() => configure({ config: base }));
delete process.env.EXPO_PUBLIC_SERVER_SECRET;
process.env.EAS_BUILD_PROFILE = 'staging';
assert.throws(() => configure({ config: base }));
console.log(
  'PASS client rejection before SDK calls, four emulator connectors, profiles and public fields',
);

delete process.env.EAS_BUILD_PROFILE;
for (const change of [
  { runtimeVersion: 'other' },
  { updates: { url: 'https://invalid.example' } },
  { extra: { eas: { projectId: 'unregistered' } } },
])
  assert.throws(() => configure({ config: { ...base, ...change } }));
process.env.EAS_PROJECT_ID = 'unregistered';
assert.throws(() => configure({ config: base }));
for (const manifest of [require('../functions/package.json'), require('../package.json')])
  assert.equal(
    Object.values(manifest.scripts).some((command) => /\bfirebase\s+deploy\b/.test(command)),
    false,
  );
