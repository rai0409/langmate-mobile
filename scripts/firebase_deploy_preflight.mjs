import { fileURLToPath } from 'node:url';

import { approvedRegistration, validateStagingRegistration } from './staging_registration.mjs';
const PLACEHOLDER = /^REPLACE_WITH_|PLACEHOLDER|YOUR_/i;

function fail(message) {
  throw new Error(`Firebase deploy preflight failed: ${message}`);
}

export function runFirebaseDeployPreflight(target, dependencies = {}) {
  const { exists, readFile, run, env } = dependencies;
  if (!['staging', 'production'].includes(target)) fail('target must be staging or production.');
  if (target === 'production') fail('production deployment is disabled.');
  if (
    !env ||
    typeof exists !== 'function' ||
    typeof readFile !== 'function' ||
    typeof run !== 'function'
  )
    fail('deployment disabled outside injected review.');
  if (!exists('.firebaserc')) fail('.firebaserc is required and must remain untracked.');
  let rc;
  try {
    rc = JSON.parse(readFile('.firebaserc'));
  } catch {
    fail('.firebaserc must contain valid project aliases.');
  }
  const aliases = rc?.projects;
  const projectId = aliases?.[target];
  if (!projectId) fail(`missing ${target} Firebase alias.`);
  if (PLACEHOLDER.test(projectId)) fail(`${target} Firebase alias is a placeholder.`);
  const approved = dependencies.approvedProjects ?? approvedRegistration;
  if (
    Object.keys(rc).length !== 1 ||
    Object.keys(aliases).length !== 2 ||
    !approved.staging ||
    !approved.production ||
    approved.staging === approved.production ||
    aliases.production !== approved.production ||
    projectId !== approved.staging ||
    env.PAIRCHI_ENV !== 'staging' ||
    env.GCLOUD_PROJECT !== projectId
  )
    fail('target is not an approved isolated staging project.');
  validateStagingRegistration(approved, env, readFile);
  checkStagingWorkspace(run, projectId);
  return { target, projectId };
}

export function checkStagingWorkspace(run, projectId) {
  if (run('git', ['ls-files', '--', '.firebaserc']).trim()) fail('aliases must remain untracked.');
  if (run('git', ['status', '--porcelain']).trim()) fail('working tree must be clean.');
  if (run('git', ['branch', '--show-current']).trim() !== 'main')
    fail('current branch must be main.');
  const head = run('git', ['rev-parse', 'HEAD']).trim();
  if (!head || head !== run('git', ['rev-parse', 'origin/main']).trim()) {
    fail('local HEAD must match origin/main.');
  }
  let activeProject;
  try {
    activeProject = run('firebase', ['use']);
  } catch {
    fail('could not determine the active Firebase project.');
  }
  if (activeProject.trim() !== projectId)
    fail('active Firebase project does not match the target alias.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = runFirebaseDeployPreflight(process.argv[2]);
    console.log(`Firebase deploy preflight passed for ${result.target}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
