// A future provisioning review must register the two projects and deployment identity.
export const approvedRegistration = Object.freeze({});

export function validateStagingRegistration(registration, env, readFile) {
  const { staging, production, bucket, deployer, audience } = registration;
  const project = (value) =>
    typeof value === 'string' &&
    /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value) &&
    !/(demo-|example|placeholder|replace|your-project)/i.test(value);
  if (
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
  let config;
  try {
    config = JSON.parse(readFile('firebase.json'));
  } catch {
    throw new Error('Firebase deploy preflight failed: invalid Firebase configuration.');
  }
  if (
    config.firestore?.rules !== 'firestore.rules' ||
    config.firestore?.indexes !== 'firestore.indexes.json' ||
    config.storage?.rules !== 'storage.rules' ||
    config.functions?.source !== 'functions' ||
    Object.keys(config.firestore).length !== 2 ||
    Object.keys(config.storage).length !== 1 ||
    Object.keys(config.functions).length !== 1
  )
    throw new Error('Firebase deploy preflight failed: unexpected deployment resources.');
}
