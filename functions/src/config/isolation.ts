export const emulatorProject = 'demo-langmate';

export function localRuntime(env = process.env): boolean {
  if (
    env.PAIRCHI_ENV !== 'development' ||
    env.GCLOUD_PROJECT !== emulatorProject ||
    (env.GOOGLE_CLOUD_PROJECT && env.GOOGLE_CLOUD_PROJECT !== emulatorProject) ||
    (env.K_SERVICE && env.FUNCTIONS_EMULATOR !== 'true') ||
    env.GOOGLE_APPLICATION_CREDENTIALS ||
    env.FIREBASE_DATABASE_EMULATOR_HOST
  )
    return false;
  try {
    const config = JSON.parse(env.FIREBASE_CONFIG || '{}');
    if (
      (config.projectId && config.projectId !== emulatorProject) ||
      (config.storageBucket &&
        ![emulatorProject + '.appspot.com', emulatorProject + '.firebasestorage.app'].includes(
          config.storageBucket,
        ))
    )
      return false;
  } catch {
    return false;
  }
  return (
    env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:8080' &&
    env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:9099' &&
    env.FIREBASE_STORAGE_EMULATOR_HOST === '127.0.0.1:9199' &&
    (!env.STORAGE_EMULATOR_HOST || env.STORAGE_EMULATOR_HOST === 'http://127.0.0.1:9199')
  );
}
