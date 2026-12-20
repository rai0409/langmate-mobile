const profiles = {
  development: 'development',
  staging: 'staging',
  preview: 'staging',
  production: 'production',
};

module.exports = ({ config }) => {
  const environment = process.env.EXPO_PUBLIC_APP_ENV;
  const local = module.require('./config/development-firebase.json');
  const pins = {
    EXPO_PUBLIC_FIREBASE_PROJECT_ID: local.projectId,
    EXPO_PUBLIC_FIREBASE_API_KEY: local.apiKey,
    EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN: local.authDomain,
    EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET: local.storageBucket,
    EXPO_PUBLIC_FIREBASE_APP_ID: local.appId,
    EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: local.messagingSenderId,
  };
  for (const [name, value] of Object.entries(pins))
    if (
      process.env[name] &&
      (!['development', 'local'].includes(environment) || process.env[name] !== value)
    )
      throw new Error('Unapproved public Firebase settings.');
  if (process.env.EXPO_PUBLIC_PRODUCTION_FIREBASE_PROJECT_ID)
    throw new Error('Production project registration is pending.');
  const publicNames = new Set([
    'EXPO_PUBLIC_APP_ENV',
    'EXPO_PUBLIC_EMULATOR_HOST',
    'EXPO_PUBLIC_PRODUCTION_FIREBASE_PROJECT_ID',
    ...Object.keys(pins),
  ]);
  // Metro injects the project root for Web LogBox before re-reading this config.
  if (
    ['development', 'local'].includes(environment) &&
    !process.env.EAS_BUILD_PROFILE &&
    process.env.EAS_BUILD !== 'true' &&
    process.env.EXPO_PUBLIC_PROJECT_ROOT === __dirname
  )
    publicNames.add('EXPO_PUBLIC_PROJECT_ROOT');
  if (
    Object.keys(process.env).some((key) => key.startsWith('EXPO_PUBLIC_') && !publicNames.has(key))
  )
    throw new Error('Unrecognized Expo public configuration field.');
  if (
    process.env.EXPO_PUBLIC_EMULATOR_HOST &&
    (!['local', 'development'].includes(environment) ||
      !['localhost', '127.0.0.1', '10.0.2.2'].includes(process.env.EXPO_PUBLIC_EMULATOR_HOST))
  )
    throw new Error('Emulator host conflicts with the build environment.');
  const base = module.require('./app.json').expo;
  if (
    config.ios?.bundleIdentifier !== base.ios.bundleIdentifier ||
    config.android?.package !== base.android.package ||
    config.ios?.googleServicesFile ||
    config.android?.googleServicesFile ||
    config.extra?.eas?.projectId !== base.extra.eas.projectId
  )
    throw new Error('Unregistered native service configuration.');
  const target = environment === 'local' ? 'development' : environment;
  const profile = process.env.EAS_BUILD_PROFILE;
  const build = module.require('./eas.json').build[profile];
  if (
    profile &&
    (!build ||
      build.channel !== target ||
      build.environment !== (target === 'staging' ? 'preview' : target) ||
      build.env?.EXPO_PUBLIC_APP_ENV !== target ||
      (target !== 'production' && build.distribution !== 'internal'))
  )
    throw new Error('Inconsistent EAS profile, channel or build environment.');
  if (profile && (!Object.hasOwn(profiles, profile) || profiles[profile] !== target))
    throw new Error('Build profile and environment disagree.');
  if (process.env.EAS_BUILD === 'true' || (profile && target !== 'development'))
    throw new Error('Cloud builds require approved environment registration.');
  if (target && !Object.values(profiles).includes(target))
    throw new Error('Unknown app environment.');
  const suffix = target === 'production' ? '' : target === 'staging' ? '.staging' : '.dev';
  if (
    process.env.EAS_PROJECT_ID ||
    config.ios?.runtimeVersion ||
    config.android?.runtimeVersion ||
    config.updates?.enabled ||
    config.updates?.url ||
    config.runtimeVersion
  )
    throw new Error('Remote update configuration requires an approved project.');
  return {
    ...config,
    name: suffix ? config.name + (target === 'staging' ? ' Staging' : ' Dev') : config.name,
    scheme: config.scheme + suffix,
    ios: { ...config.ios, bundleIdentifier: config.ios.bundleIdentifier + suffix },
    android: { ...config.android, package: config.android.package + suffix },
    updates: { enabled: false },
    extra: { environment: target ?? null },
  };
};
