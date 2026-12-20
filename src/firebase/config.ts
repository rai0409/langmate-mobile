import localOptions from '../../config/development-firebase.json';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { initializeApp, type FirebaseApp } from 'firebase/app';
import * as FirebaseAuth from 'firebase/auth';
import type { Auth, Persistence } from 'firebase/auth';
import Constants from 'expo-constants';
import { getFunctions, connectFunctionsEmulator } from 'firebase/functions';
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore';
import { connectStorageEmulator, getStorage, type FirebaseStorage } from 'firebase/storage';
import { Platform } from 'react-native';

// EXPO_PUBLIC_* vars must be referenced with static dot notation so the
// Expo bundler can inline them.
const firebaseConfig = {
  apiKey: process.env.EXPO_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.EXPO_PUBLIC_FIREBASE_APP_ID,
};

const appEnvironment = process.env.EXPO_PUBLIC_APP_ENV;
const host =
  process.env.EXPO_PUBLIC_EMULATOR_HOST || (Platform.OS === 'android' ? '10.0.2.2' : '127.0.0.1');

export function getAppEnvironment() {
  return appEnvironment === 'local' ? 'development' : appEnvironment;
}

function firebaseConfigError(): string | null {
  const target = getAppEnvironment();
  if (!target || !['development', 'staging', 'production'].includes(target))
    return 'Firebase environment is missing or invalid.';
  if (target !== 'development') return 'Cloud Firebase registration is awaiting approval.';
  const config = Constants.expoConfig;
  // Expo's Web manifest omits both native sections. Reject partial or conflicting IDs.
  const nativeId = 'com.rai0409.pairchi.dev';
  const nativeIdentity =
    config?.ios?.bundleIdentifier === nativeId && config?.android?.package === nativeId;
  const identityMatches =
    Platform.OS === 'web'
      ? (config?.ios === undefined && config?.android === undefined) || nativeIdentity
      : nativeIdentity;
  if (
    !config ||
    config.name !== 'Pairchi Dev' ||
    config.slug !== 'pairchi' ||
    config.scheme !== 'pairchi.dev' ||
    config.ios?.runtimeVersion ||
    config.android?.runtimeVersion ||
    config.updates?.enabled ||
    config.updates?.url ||
    config.runtimeVersion ||
    config.ios?.googleServicesFile ||
    config.android?.googleServicesFile ||
    config.extra?.environment !== target ||
    !identityMatches ||
    Constants.easConfig?.projectId ||
    config.extra?.eas?.projectId
  )
    return 'Development build identity mismatch.';
  if (
    !['localhost', '127.0.0.1'].includes(host) &&
    !(Platform.OS === 'android' && host === '10.0.2.2')
  )
    return 'Invalid local emulator host.';
  for (const key of Object.keys(localOptions) as (keyof typeof localOptions)[])
    if (firebaseConfig[key] && firebaseConfig[key] !== localOptions[key])
      return 'Firebase configuration conflicts with the development emulator.';
  return null;
}
export function getFirebaseConfigurationError() {
  return firebaseConfigError();
}

export function hasFirebaseConfig(): boolean {
  return firebaseConfigError() === null;
}

let firebaseApp: FirebaseApp | null = null;
let auth: Auth | null = null;
let db: Firestore | null = null;
let storage: FirebaseStorage | null = null;

const firebaseAuthWithReactNativePersistence = FirebaseAuth as typeof FirebaseAuth & {
  getReactNativePersistence?: (storage: typeof AsyncStorage) => Persistence;
};

function initializeFirebaseAuth(app: FirebaseApp): Auth {
  if (Platform.OS === 'web') {
    return FirebaseAuth.getAuth(app);
  }

  const getReactNativePersistence =
    firebaseAuthWithReactNativePersistence.getReactNativePersistence;
  if (!getReactNativePersistence) {
    throw new Error('Firebase Auth React Native persistence is unavailable in this runtime.');
  }

  try {
    return FirebaseAuth.initializeAuth(app, {
      persistence: getReactNativePersistence(AsyncStorage),
    });
  } catch {
    return FirebaseAuth.getAuth(app);
  }
}

if (hasFirebaseConfig()) {
  firebaseApp = initializeApp(localOptions, 'pairchi-development');
  auth = initializeFirebaseAuth(firebaseApp);
  FirebaseAuth.connectAuthEmulator(auth, 'http://' + host + ':9099', { disableWarnings: true });
  db = getFirestore(firebaseApp);
  connectFirestoreEmulator(db, host, 8080);
  storage = getStorage(firebaseApp);
  connectStorageEmulator(storage, host, 9199);
  connectFunctionsEmulator(getFunctions(firebaseApp, 'asia-northeast1'), host, 5001);
}

export { firebaseApp, auth, db, storage };

export function requireAuth(): Auth {
  if (!auth) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env and fill in your Firebase settings.',
    );
  }
  return auth;
}

export function requireDb(): Firestore {
  if (!db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env and fill in your Firebase settings.',
    );
  }
  return db;
}

export function requireStorage(): FirebaseStorage {
  if (!storage) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env and fill in your Firebase settings.',
    );
  }
  return storage;
}
