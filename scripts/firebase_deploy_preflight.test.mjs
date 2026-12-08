import assert from 'node:assert/strict';
import { runFirebaseDeployPreflight } from './firebase_deploy_preflight.mjs';

const aliases = JSON.stringify({
  projects: { staging: 'langmate-staging', production: 'langmate-production' },
});
const registration = {
  ...JSON.parse(aliases).projects,
  bucket: 'langmate-staging.appspot.com',
  deployer: 'fixture@langmate-staging.iam.gserviceaccount.com',
  audience:
    '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/fixture/providers/fixture',
};
const credential = {
  type: 'external_account',
  token_url: 'https://sts.googleapis.com/v1/token',
  credential_source: { file: 'fixture-oidc-token' },
  audience: registration.audience,
  service_account_impersonation_url:
    'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' +
    registration.deployer +
    ':generateAccessToken',
};
function dependencies(overrides = {}) {
  const output = {
    'git status --porcelain': '',
    'git branch --show-current': 'main',
    'git rev-parse HEAD': 'sha',
    'git rev-parse origin/main': 'sha',
    'firebase use': 'langmate-staging',
  };
  return {
    exists: () => true,
    readFile: (path) =>
      path === '.firebaserc'
        ? aliases
        : path === 'fixture-wif'
          ? JSON.stringify(credential)
          : JSON.stringify({
              firestore: { rules: 'firestore.rules', indexes: 'firestore.indexes.json' },
              storage: { rules: 'storage.rules' },
              functions: { source: 'functions' },
            }),
    run: (command, args) => output[`${command} ${args.join(' ')}`] ?? '',
    approvedProjects: registration,
    env: {
      PAIRCHI_DATA_POLICY: 'synthetic-only',
      PAIRCHI_EXTERNAL_PUSH: 'disabled',
      PAIRCHI_DELETION_DISPATCH: 'disabled',
      GOOGLE_APPLICATION_CREDENTIALS: 'fixture-wif',
      PAIRCHI_STORAGE_BUCKET: registration.bucket,
      PAIRCHI_ENV: 'staging',
      GCLOUD_PROJECT: 'langmate-staging',
    },
    ...overrides,
  };
}
function fails(name, target, overrides) {
  assert.throws(
    () => runFirebaseDeployPreflight(target, dependencies(overrides)),
    /Firebase deploy preflight failed/,
  );
  console.log(`PASS ${name}`);
}

fails('missing environment', undefined);
fails('invalid environment', 'local');
fails('missing .firebaserc', 'staging', { exists: () => false });
fails('missing alias', 'staging', { readFile: () => JSON.stringify({ projects: {} }) });
fails('placeholder alias', 'staging', {
  readFile: () => JSON.stringify({ projects: { staging: 'REPLACE_WITH_STAGING_PROJECT_ID' } }),
});
fails('dirty working tree', 'staging', {
  run: (c, a) => (c === 'git' && a[0] === 'status' ? ' M file' : dependencies().run(c, a)),
});
fails('non-main branch', 'staging', {
  run: (c, a) => (c === 'git' && a[0] === 'branch' ? 'feature/test' : dependencies().run(c, a)),
});
fails('outdated HEAD', 'staging', {
  run: (c, a) =>
    c === 'git' && a.join(' ') === 'rev-parse origin/main' ? 'other' : dependencies().run(c, a),
});
fails('active project mismatch', 'staging', {
  run: (c, a) => (c === 'firebase' ? 'langmate-staging-suffix' : dependencies().run(c, a)),
});
fails('missing production token', 'production');
fails('invalid production token', 'production', { env: { CONFIRM_PRODUCTION_DEPLOY: 'wrong' } });
assert.deepEqual(runFirebaseDeployPreflight('staging', dependencies()), {
  target: 'staging',
  projectId: 'langmate-staging',
});
console.log('PASS staging success');
fails('production refuses even a valid former token', 'production', {
  env: { CONFIRM_PRODUCTION_DEPLOY: 'CONFIRM_PRODUCTION_DEPLOY' },
});
fails('unregistered staging', 'staging', { approvedProjects: {} });

for (const key of Object.keys(dependencies().env))
  fails('missing ' + key, 'staging', { env: { ...dependencies().env, [key]: undefined } });
fails('collision', 'staging', {
  approvedProjects: { ...registration, production: registration.staging },
});
fails('untrusted issuer target', 'staging', {
  approvedProjects: { ...registration, audience: registration.audience + '-other' },
});
