import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as staging from './firebase_deploy_staging.mjs';
import { runFirebaseDeployPreflight } from './firebase_deploy_preflight.mjs';
import { approvedRegistration } from './staging_registration.mjs';

const commands = [
  ['git', ['ls-files', '--', '.firebaserc']],
  ['git', ['status', '--porcelain']],
  ['git', ['branch', '--show-current']],
  ['git', ['rev-parse', 'HEAD']],
  ['git', ['rev-parse', 'origin/main']],
  ['firebase', ['use']],
];
const resources = ['firestore:rules', 'firestore:indexes', 'storage'];
const project = 'fixture-stage';
const bucket = project + '.appspot.com';
const origin = 'https://fixture-stage.web.app';
const webAppId = '1:123456789012:web:abcd01';
const deployer = 'fixture@fixture-stage.iam.gserviceaccount.com';
const audience =
  '//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/fixture/providers/fixture';
const issuer = 'https://fixture.invalid';
const source = '/fixture/oidc';
function fixture(dual = false) {
  const approvedProjects = {
    version: 1,
    mode: dual ? 'S+P' : 'S-only',
    approved: true,
    staging: project,
    production: dual ? 'fixture-prod' : null,
    projectNumber: '123456789012',
    bucket,
    origin,
    webAppId,
    deployer,
    audience,
    issuer,
    source,
    resources: [...resources],
  };
  const env = {
    PAIRCHI_ENV: 'staging',
    GCLOUD_PROJECT: project,
    GOOGLE_CLOUD_PROJECT: project,
    PAIRCHI_PROJECT_NUMBER: '123456789012',
    PAIRCHI_STORAGE_BUCKET: bucket,
    PAIRCHI_ORIGIN: origin,
    PAIRCHI_WEB_APP_ID: webAppId,
    PAIRCHI_DATA_POLICY: 'synthetic-only',
    PAIRCHI_DELETION_DISPATCH: 'disabled',
    PAIRCHI_EXTERNAL_PUSH: 'disabled',
    CONFIRM_STAGING_DEPLOY: 'CONFIRM_STAGING_DEPLOY',
    CONFIRM_STAGING_FIREBASE_PREREQUISITES: 'CONFIRM_STAGING_FIREBASE_PREREQUISITES',
  };
  const projects = dual ? { staging: project, production: 'fixture-prod' } : { staging: project };
  const identity = {
    type: 'external_account',
    token_url: 'https://sts.googleapis.com/v1/token',
    audience,
    issuer,
    credential_source: { file: source },
    service_account_impersonation_url:
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' +
      deployer +
      ':generateAccessToken',
  };
  const config = {
    firestore: { rules: 'firestore.rules', indexes: 'firestore.indexes.json' },
    storage: { rules: 'storage.rules' },
    functions: { source: 'functions' },
  };
  const files = {
    '.firebaserc': { projects },
    'identity-plan.json': identity,
    'firebase.json': config,
  };
  const calls = [],
    reads = [];
  const outputs = ['', '', 'main', 'a'.repeat(40), 'a'.repeat(40), project];
  const dependencies = {
    approvedProjects,
    env,
    readFile(path) {
      reads.push(path);
      return JSON.stringify(files[path]);
    },
    run(command, args) {
      calls.push([command, args]);
      return outputs[calls.length - 1];
    },
  };
  return {
    approvedProjects,
    env,
    projects,
    identity,
    config,
    files,
    outputs,
    calls,
    reads,
    plan: (target = 'staging') => staging.planStagingRelease(target, dependencies),
  };
}
function blocked(f, count = 0, target) {
  assert.throws(
    () => f.plan(target),
    /Firebase deploy preflight failed|confirmation token|not allowed in CI/i,
  );
  assert.deepEqual(f.calls, commands.slice(0, count));
  assert.ok(f.reads.every((path) => Object.hasOwn(f.files, path)));
}
test('STG-01 S-only and S+P plan only approved rules and indexes', () => {
  for (const dual of [false, true]) {
    const f = fixture(dual);
    assert.deepEqual(f.plan(), { target: 'staging', projectId: project, resources });
    assert.deepEqual(f.calls, commands);
    assert.deepEqual(f.reads, ['.firebaserc', 'identity-plan.json', 'firebase.json']);
  }
});
test('STG-02 registration never inferred or downgraded', () => {
  assert.deepEqual(approvedRegistration, {});
  for (const patch of [
    { version: 0 },
    { version: undefined },
    { mode: 'S+P' },
    { mode: 'legacy' },
    { production: undefined },
    { production: 'fixture-prod' },
    { extra: true },
    { staging: 'demo-langmate' },
  ]) {
    const f = fixture();
    Object.assign(f.approvedProjects, patch);
    blocked(f);
  }
  for (const keys of [[], ['staging', 'production', 'bucket', 'deployer', 'audience']]) {
    const f = fixture(true);
    for (const key of Object.keys(f.approvedProjects))
      if (!keys.includes(key)) delete f.approvedProjects[key];
    blocked(f);
  }
  for (const patch of [
    { default: project },
    { production: 'fixture-prod' },
    { staging: 'other' },
  ]) {
    const f = fixture();
    Object.assign(f.projects, patch);
    blocked(f);
  }
  for (const production of [project, null, 'demo-langmate']) {
    const f = fixture(true);
    f.projects.production = f.approvedProjects.production = production;
    blocked(f);
  }
  const f = fixture(true);
  delete f.projects.production;
  blocked(f);
});
test('STG-03 reject mismatched or internally contradictory tuple', () => {
  for (const patch of [
    { approved: false },
    { bucket: '' },
    { projectNumber: '01' },
    { origin: 'https://other.web.app' },
    { webAppId: '1:9:web:abcd01' },
    { resources: [...resources, 'functions'] },
    { deployer: 'bad' },
    { audience: '//iam.googleapis.com/projects/other' },
    { issuer: 'http://fixture.invalid' },
    { source: '' },
  ]) {
    const f = fixture();
    Object.assign(f.approvedProjects, patch);
    blocked(f);
  }
  for (const key of Object.keys(fixture().env)) {
    const f = fixture();
    f.env[key] = 'other';
    blocked(f);
  }
  for (const key of [
    'FIREBASE_TOKEN',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'FIRESTORE_EMULATOR_HOST',
    'EAS_PROJECT_ID',
    'PAIRCHI_EXTRA',
  ]) {
    const f = fixture();
    f.env[key] = 'other';
    blocked(f);
  }
  for (const [key, env, value] of [
    ['origin', 'PAIRCHI_ORIGIN', 'https://other.web.app'],
    ['bucket', 'PAIRCHI_STORAGE_BUCKET', 'other.appspot.com'],
    ['webAppId', 'PAIRCHI_WEB_APP_ID', '1:9:web:abcd01'],
  ]) {
    const f = fixture();
    f.approvedProjects[key] = f.env[env] = value;
    blocked(f);
  }
});
test('STG-04 reject unapproved resources and WIF inputs', () => {
  for (const key of Object.keys(fixture().identity)) {
    const f = fixture();
    f.identity[key] = 'other';
    blocked(f);
  }
  for (const patch of [
    { executable: {} },
    { url: 'https://fixture.invalid' },
    { file: '/other' },
  ]) {
    const f = fixture();
    Object.assign(f.identity.credential_source, patch);
    blocked(f);
  }
  for (const key of ['firestore', 'storage', 'functions']) {
    const f = fixture();
    f.config[key].extra = true;
    blocked(f);
  }
  for (const name of Object.keys(fixture().files)) {
    const f = fixture();
    f.files[name].extra = 1;
    blocked(f);
    const bad = fixture();
    bad.files[name] = undefined;
    blocked(bad);
  }
});
test('STG-05 reject before any build or deploy', () => {
  for (const target of ['local', 'production']) blocked(fixture(), 0, target);
  for (const key of ['CI', 'CONFIRM_STAGING_DEPLOY', 'CONFIRM_STAGING_FIREBASE_PREREQUISITES']) {
    const f = fixture();
    if (key === 'CI') f.env.CI = 'true';
    else delete f.env[key];
    blocked(f);
    assert.deepEqual(f.reads, []);
  }
  for (const [i, value] of [
    [0, '.firebaserc'],
    [1, ' M file'],
    [2, 'dev'],
    [3, 'b'.repeat(40)],
    [5, 'fixture-prod'],
  ]) {
    const f = fixture();
    f.outputs[i] = value;
    blocked(f, i === 3 ? 5 : i + 1);
  }
});

const require = createRequire(import.meta.url);
const base = require('../app.json').expo;
const configureSource = readFileSync('app.config.js', 'utf8');
function configure(env = {}, config = base) {
  const module = { require: createRequire(new URL('../app.config.js', import.meta.url)) };
  runInNewContext(configureSource, {
    module,
    process: { env: { EXPO_PUBLIC_APP_ENV: 'development', ...env } },
    __dirname: process.cwd(),
  });
  return module.exports({ config });
}
function transpileSource(path) {
  return ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}
const client = transpileSource('src/firebase/config.ts');
test('STG-06 development identity and OTA gates precede SDK and persistence', () => {
  for (const platform of ['ios', 'android', 'web']) {
    const cases = [
      [{}, { updates: { enabled: true } }],
      [{}, { updates: { url: 'https://fixture.invalid' } }],
      [{}, { runtimeVersion: 'other' }],
      [{}, { ios: { ...configure().ios, googleServicesFile: 'other' } }],
      [{}, { android: { ...configure().android, googleServicesFile: 'other' } }],
      [{}, { scheme: 'other' }],
      [{ EXPO_PUBLIC_APP_ENV: 'staging' }, {}],
      [{ EXPO_PUBLIC_APP_ENV: 'production' }, {}],
      [{ EXPO_PUBLIC_APP_ENV: 'other' }, {}],
      [{ EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN: 'other' }, {}],
      [{ EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET: 'other' }, {}],
      [{ EXPO_PUBLIC_FIREBASE_APP_ID: 'other' }, {}],
      [{ EXPO_PUBLIC_EMULATOR_HOST: 'other' }, {}],
    ];
    if (platform !== 'android') cases.push([{ EXPO_PUBLIC_EMULATOR_HOST: '10.0.2.2' }, {}]);
    for (const [fields, patch] of [[{}, {}], ...cases]) {
      const calls = [],
        exports = {};
      const load = (id) => {
        if (id.endsWith('development-firebase.json'))
          return require('../config/development-firebase.json');
        if (id === 'expo-constants') return { expoConfig: { ...configure(), ...patch } };
        if (id === 'react-native') return { Platform: { OS: platform } };
        if (id.startsWith('@react-native')) return {};
        return new Proxy(
          {},
          {
            get: (_, key) =>
              key === '__esModule'
                ? true
                : (...args) => {
                    calls.push([key, ...args]);
                    return {};
                  },
          },
        );
      };
      runInNewContext(client, {
        exports,
        require: load,
        process: { env: { EXPO_PUBLIC_APP_ENV: 'development', ...fields } },
      });
      if (Object.keys(fields).length + Object.keys(patch).length) {
        assert.ok(exports.getFirebaseConfigurationError(), platform + JSON.stringify(patch));
        assert.deepEqual(calls, []);
      } else {
        assert.equal(exports.getFirebaseConfigurationError(), null);
        assert.equal(calls.filter(([key]) => key === 'initializeApp').length, 1);
        const host = platform === 'android' ? '10.0.2.2' : '127.0.0.1';
        assert.deepEqual(
          calls
            .filter(([key]) => key.startsWith('connect'))
            .map(([key, , endpoint, port]) =>
              key === 'connectAuthEmulator' ? endpoint : endpoint + ':' + port,
            ),
          ['http://' + host + ':9099', host + ':8080', host + ':9199', host + ':5001'],
        );
      }
    }
  }
});

const index = transpileSource('functions/src/index.ts');
const isolation = transpileSource('functions/src/config/isolation.ts');
test('STG-07 onInit validates the entire demo tuple before Admin initialization', () => {
  const env = {
    PAIRCHI_ENV: 'development',
    GCLOUD_PROJECT: 'demo-langmate',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
    FIREBASE_CONFIG: JSON.stringify({
      projectId: 'demo-langmate',
      databaseURL: 'https://demo-langmate.firebaseio.com',
      storageBucket: 'demo-langmate.appspot.com',
    }),
  };
  for (const patch of [
    {},
    { PAIRCHI_ENV: 'staging' },
    { PAIRCHI_ENV: 'production' },
    { PAIRCHI_ENV: 'other' },
    { GCLOUD_PROJECT: 'other' },
    { FIRESTORE_EMULATOR_HOST: '127.0.0.1:9099' },
    { FIREBASE_AUTH_EMULATOR_HOST: 'other' },
    { FIREBASE_STORAGE_EMULATOR_HOST: 'other' },
    { FIREBASE_TOKEN: 'synthetic' },
    ...[
      [],
      false,
      { storageBucket: '' },
      { projectId: null },
      { authDomain: 'other' },
      { databaseURL: 'https://other.invalid' },
    ].map((config) => ({ FIREBASE_CONFIG: JSON.stringify(config) })),
  ]) {
    let init;
    const calls = [],
      guard = {};
    const process = { env: { ...env, ...patch } };
    runInNewContext(isolation, { exports: guard, process });
    runInNewContext(index, {
      exports: {},
      process,
      require(id) {
        if (id === 'firebase-admin/app') return { initializeApp: (options) => calls.push(options) };
        if (id === 'firebase-functions/v2/core')
          return {
            onInit: (callback) => {
              init = callback;
            },
          };
        if (id === './config/isolation') return guard;
        return {};
      },
    });
    assert.equal(typeof init, 'function');
    if (Object.keys(patch).length) {
      assert.throws(init, /not approved/);
      assert.deepEqual(calls, []);
    } else {
      init();
      assert.deepEqual(
        calls.map((options) => ({ ...options })),
        [{ projectId: 'demo-langmate', storageBucket: 'demo-langmate.appspot.com' }],
      );
    }
  }
});
test('STG-08 Expo pins and cloud overrides are isolated', () => {
  assert.equal(configure().ios.bundleIdentifier, 'com.rai0409.pairchi.dev');
  for (const patch of [
    { EXPO_PUBLIC_APP_ENV: 'unknown' },
    { EXPO_PUBLIC_EXTRA: 'unknown' },
    { EXPO_PUBLIC_APP_ENV: 'staging', EXPO_PUBLIC_FIREBASE_PROJECT_ID: 'demo-langmate' },
    { EXPO_PUBLIC_APP_ENV: 'production', EXPO_PUBLIC_FIREBASE_API_KEY: 'demo-api-key' },
    { EAS_BUILD: 'true' },
    { EAS_PROJECT_ID: 'other' },
  ])
    assert.throws(() => configure(patch));
  for (const patch of [
    { ios: { ...base.ios, bundleIdentifier: 'other' } },
    { android: { ...base.android, package: 'other' } },
    { updates: { enabled: true } },
    { runtimeVersion: 'other' },
  ])
    assert.throws(() => configure({}, { ...base, ...patch }));
});

test('STG-09 review results cannot enter the legacy command simulation', () => {
  const f = fixture(true);
  const calls = [];
  const run = (...args) => calls.push(args);
  const plan = f.plan();
  assert.throws(
    () => staging.runFirebaseStagingDeploy({ env: f.env, preflight: () => plan, run }),
    /target mismatch/,
  );
  assert.deepEqual(calls, []);
  for (const approvedProjects of [f.approvedProjects, { ...f.approvedProjects, other: true }]) {
    const deps = {
      env: f.env,
      approvedProjects,
      run,
      exists: () => true,
      readFile(path) {
        calls.push(path);
        return JSON.stringify(f.files[path]);
      },
    };
    assert.throws(
      () => runFirebaseDeployPreflight('staging', deps),
      /Firebase deploy preflight failed/,
    );
    assert.deepEqual(calls.splice(0), ['.firebaserc']);
  }
  for (const os of ['ios', 'android']) {
    assert.throws(() =>
      configure({}, { ...base, [os]: { ...base[os], runtimeVersion: 'unknown' } }),
    );
  }
});
