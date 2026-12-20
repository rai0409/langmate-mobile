import { fileURLToPath } from 'node:url';
import { validateStagingPlan } from './staging_registration.mjs';
import { checkStagingWorkspace } from './firebase_deploy_preflight.mjs';

export const STAGING_DEPLOY_CONFIRMATION_TOKEN = 'CONFIRM_STAGING_DEPLOY';
export const STAGING_PREREQUISITES_CONFIRMATION_TOKEN = 'CONFIRM_STAGING_FIREBASE_PREREQUISITES';

function confirm(env) {
  if (env.CI) throw new Error('Firebase staging deploy is not allowed in CI.');
  if (env.CONFIRM_STAGING_DEPLOY !== STAGING_DEPLOY_CONFIRMATION_TOKEN) {
    throw new Error('staging deploy confirmation token is required.');
  }
  if (env.CONFIRM_STAGING_FIREBASE_PREREQUISITES !== STAGING_PREREQUISITES_CONFIRMATION_TOKEN) {
    throw new Error('staging Firebase prerequisites confirmation token is required.');
  }
}

export function planStagingRelease(target, { approvedProjects, env, run, readFile } = {}) {
  if (target !== 'staging' || !env || typeof run !== 'function' || typeof readFile !== 'function')
    throw new Error(
      'Firebase deploy preflight failed: only injected staging reviews are supported.',
    );
  confirm(env);
  const settings = { ...env };
  delete settings.CONFIRM_STAGING_DEPLOY;
  delete settings.CONFIRM_STAGING_FIREBASE_PREREQUISITES;
  const plan = validateStagingPlan(approvedProjects, settings, readFile);
  checkStagingWorkspace(run, plan.projectId);
  return plan;
}

// Legacy command contract simulation only. Never route a plan or a CLI invocation here.
export function runFirebaseStagingDeploy({ preflight, run, env, log = console.log } = {}) {
  if (!env || typeof preflight !== 'function' || typeof run !== 'function')
    throw new Error('Staging deployment disabled outside injected review.');
  confirm(env);
  const result = preflight('staging');
  const { target, projectId } = result;
  if (
    Object.keys(result).length !== 2 ||
    target !== 'staging' ||
    !projectId ||
    env.PAIRCHI_ENV !== 'staging' ||
    env.GCLOUD_PROJECT !== projectId
  )
    throw new Error('Explicit staging deployment target mismatch.');
  run('npm', ['--prefix', 'functions', 'run', 'build']);
  const deployTarget = 'firestore:rules,firestore:indexes,storage,functions';
  run('firebase', ['deploy', '--only', deployTarget, '--project', projectId]);
  log('Firebase staging deploy completed.');
  log(`project ID: ${projectId}`);
  log(`deploy target: ${deployTarget}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    runFirebaseStagingDeploy();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
