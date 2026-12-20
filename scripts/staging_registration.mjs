import { isDeepStrictEqual } from 'node:util';

// No live registration. The review inputs are supplied in memory.
export const approvedRegistration = Object.freeze({});

const project = (value) =>
  typeof value === 'string' &&
  /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value) &&
  !/(demo-|example|placeholder|replace|your-project)/i.test(value);

const resources = Object.freeze(['firestore:rules', 'firestore:indexes', 'storage']);
const configuration = {
  firestore: { rules: 'firestore.rules', indexes: 'firestore.indexes.json' },
  storage: { rules: 'storage.rules' },
  functions: { source: 'functions' },
};

function check(valid) {
  if (!valid) throw new Error('Firebase deploy preflight failed: staging plan mismatch.');
}

function checkFile(readFile, path, expected) {
  let value;
  try {
    value = JSON.parse(readFile(path));
  } catch {
    throw new Error('Firebase deploy preflight failed: invalid review input.');
  }
  check(isDeepStrictEqual(value, expected));
}

// An independent, synthetic deployment observation must match the reviewed registration.
// The identity document is a description of the intended federation, never an ADC file.
export function validateStagingPlan(registration, env, readFile) {
  check(registration && typeof registration === 'object');
  const {
    mode,
    staging,
    production,
    projectNumber,
    bucket,
    origin,
    webAppId,
    deployer,
    audience,
    issuer,
    source,
  } = registration;
  check(project(staging));
  if (mode === 'S-only') check(production === null);
  else check(mode === 'S+P' && project(production) && staging !== production);
  check(typeof projectNumber === 'string' && /^[1-9][0-9]{5,18}$/.test(projectNumber));
  check([staging + '.appspot.com', staging + '.firebasestorage.app'].includes(bucket));
  check(origin === 'https://' + staging + '.web.app');
  check(
    typeof webAppId === 'string' &&
      new RegExp('^1:' + projectNumber + ':web:[a-f0-9]+$').test(webAppId),
  );
  check(
    typeof deployer === 'string' &&
      /^[a-z][a-z0-9-]{4,28}[a-z0-9]@/.test(deployer) &&
      deployer.slice(deployer.indexOf('@')) === '@' + staging + '.iam.gserviceaccount.com',
  );
  const prefix =
    '//iam.googleapis.com/projects/' + projectNumber + '/locations/global/workloadIdentityPools/';
  check(
    typeof audience === 'string' &&
      audience.startsWith(prefix) &&
      /^[a-z][a-z0-9-]+\/providers\/[a-z][a-z0-9-]+$/.test(audience.slice(prefix.length)),
  );
  // No real issuer or token input has been approved. Only reserved synthetic hosts.
  check(typeof issuer === 'string' && /^https:\/\/[a-z][a-z0-9-]*\.invalid$/.test(issuer));
  check(typeof source === 'string' && /^\/fixture\/[a-z][a-z0-9-]*$/.test(source));
  check(
    isDeepStrictEqual(registration, {
      version: 1,
      mode,
      approved: true,
      staging,
      production,
      projectNumber,
      bucket,
      origin,
      webAppId,
      deployer,
      audience,
      issuer,
      source,
      resources,
    }),
  );
  check(
    isDeepStrictEqual(env, {
      PAIRCHI_ENV: 'staging',
      GCLOUD_PROJECT: staging,
      GOOGLE_CLOUD_PROJECT: staging,
      PAIRCHI_PROJECT_NUMBER: projectNumber,
      PAIRCHI_STORAGE_BUCKET: bucket,
      PAIRCHI_ORIGIN: origin,
      PAIRCHI_WEB_APP_ID: webAppId,
      PAIRCHI_DATA_POLICY: 'synthetic-only',
      PAIRCHI_DELETION_DISPATCH: 'disabled',
      PAIRCHI_EXTERNAL_PUSH: 'disabled',
    }),
  );
  checkFile(readFile, '.firebaserc', {
    projects: production ? { staging, production } : { staging },
  });
  checkFile(readFile, 'identity-plan.json', {
    type: 'external_account',
    token_url: 'https://sts.googleapis.com/v1/token',
    audience,
    issuer,
    credential_source: { file: source },
    service_account_impersonation_url:
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' +
      deployer +
      ':generateAccessToken',
  });
  checkFile(readFile, 'firebase.json', configuration);
  return { target: 'staging', projectId: staging, resources };
}

// Retain the original S+P simulation for existing callers. It cannot issue a v1 plan.
export function validateStagingRegistration(registration, env, readFile) {
  const { staging, production, bucket, deployer, audience } = registration;
  if (
    !isDeepStrictEqual(registration, { staging, production, bucket, deployer, audience }) ||
    !project(staging) ||
    !project(production) ||
    staging === production ||
    ![staging + '.appspot.com', staging + '.firebasestorage.app'].includes(bucket) ||
    env.PAIRCHI_STORAGE_BUCKET !== bucket ||
    env.PAIRCHI_ENV !== 'staging' ||
    env.GCLOUD_PROJECT !== staging ||
    env.PAIRCHI_DATA_POLICY !== 'synthetic-only' ||
    env.PAIRCHI_DELETION_DISPATCH !== 'disabled' ||
    env.PAIRCHI_EXTERNAL_PUSH !== 'disabled' ||
    env.FIREBASE_TOKEN ||
    !env.GOOGLE_APPLICATION_CREDENTIALS ||
    typeof deployer !== 'string' ||
    !deployer.endsWith('@' + staging + '.iam.gserviceaccount.com') ||
    typeof audience !== 'string' ||
    !audience.startsWith('//iam.googleapis.com/projects/')
  )
    throw new Error('Firebase deploy preflight failed: staging registration mismatch.');
  let credential;
  try {
    credential = JSON.parse(readFile(env.GOOGLE_APPLICATION_CREDENTIALS));
  } catch {
    throw new Error('Firebase deploy preflight failed: federation configuration unavailable.');
  }
  if (
    credential.type !== 'external_account' ||
    credential.token_url !== 'https://sts.googleapis.com/v1/token' ||
    !credential.credential_source ||
    credential.credential_source.executable ||
    (!credential.credential_source.file && !credential.credential_source.url) ||
    credential.audience !== audience ||
    credential.service_account_impersonation_url !==
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' +
        deployer +
        ':generateAccessToken'
  )
    throw new Error(
      'Firebase deploy preflight failed: unexpected deployment identity configuration.',
    );
  checkFile(readFile, 'firebase.json', configuration);
}
