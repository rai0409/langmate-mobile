import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { auth, firebaseApp, hasFirebaseConfig } from '../firebase/config';

const storageKey = 'pairchi.push.installation.v2';
type Disable = { uid: string; sequence: number };
type Installation = { secret: string; sequence: number; active: string | null; pending: Disable[] };
let queue = Promise.resolve();
let epoch = 0;

function serialized<T>(action: () => Promise<T>): Promise<T> {
  const result = queue.then(action);
  queue = result.then(
    () => {},
    () => {},
  );
  return result;
}

async function readInstallation(): Promise<Installation> {
  const existing = await AsyncStorage.getItem(storageKey);
  if (existing) return JSON.parse(existing);
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return {
    secret: Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''),
    sequence: 0,
    active: null,
    pending: [],
  };
}
const save = (value: Installation) => AsyncStorage.setItem(storageKey, JSON.stringify(value));

function closeActive(installation: Installation) {
  if (!installation.active) return;
  installation.pending.push({ uid: installation.active, sequence: ++installation.sequence });
  installation.active = null;
}

async function call(data: Record<string, unknown>) {
  if (!firebaseApp) throw new Error('Registration unavailable.');
  return httpsCallable(getFunctions(firebaseApp, 'asia-northeast1'), 'updatePushRegistration', {
    timeout: 4000,
  })(data);
}
async function drain(installation: Installation) {
  while (installation.pending.length) {
    await call({ ...installation.pending[0], secret: installation.secret, action: 'disable' });
    installation.pending.shift();
    await save(installation);
  }
}

async function nativeToken(): Promise<string | null> {
  const projectId = Constants.easConfig?.projectId;
  if (!Device.isDevice || !projectId || process.env.EXPO_PUBLIC_APP_ENV !== 'production')
    return null;
  const existing = await Notifications.getPermissionsAsync();
  const permission =
    existing.status === 'granted' ? existing : await Notifications.requestPermissionsAsync();
  if (permission.status !== 'granted') return null;
  return (await Notifications.getExpoPushTokenAsync({ projectId })).data;
}

export function cancelPushRegistration() {
  epoch++;
}

export async function registerExpoPushToken(uid: string, readToken = nativeToken): Promise<void> {
  const session = ++epoch;
  const current = () => session === epoch && auth?.currentUser?.uid === uid;
  if (Platform.OS === 'web' || !hasFirebaseConfig() || !current()) return;
  try {
    await serialized(async () => {
      if (!current()) return;
      const installation = await readInstallation();
      if (installation.active && installation.active !== uid) {
        closeActive(installation);
        await save(installation);
      }
      await drain(installation);
    });
    if (!current()) return;
    const token = await readToken().catch(() => null);
    await serialized(async () => {
      if (!current()) return;
      const installation = await readInstallation();
      if (!current()) return;
      if (!token) {
        closeActive(installation);
        await save(installation);
        await drain(installation);
        return;
      }
      installation.active = uid;
      const sequence = ++installation.sequence;
      await save(installation);
      if (current())
        await call({
          uid,
          secret: installation.secret,
          sequence,
          action: 'register',
          token,
          platform: Platform.OS,
        });
    });
  } catch {
    /* A later session or foreground refresh retries durable revocations. */
  }
}

export async function invalidateCurrentExpoPushToken(uid: string): Promise<boolean> {
  cancelPushRegistration();
  if (Platform.OS === 'web' || !hasFirebaseConfig()) return true;
  try {
    return await serialized(async () => {
      const installation = await readInstallation();
      if (installation.active === uid) {
        closeActive(installation);
        await save(installation);
      }
      await drain(installation);
      return true;
    });
  } catch {
    return false;
  }
}
