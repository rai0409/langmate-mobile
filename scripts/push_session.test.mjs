import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import ts from 'typescript';
const source = readFileSync('src/repositories/pushTokenRepository.ts', 'utf8');
const js = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    esModuleInterop: true,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const storage = new Map(),
  calls = [],
  config = {
    auth: { currentUser: { uid: 'alice' } },
    firebaseApp: {},
    hasFirebaseConfig: () => true,
  };
let offline = false;
const modules = {
  '@react-native-async-storage/async-storage': {
    getItem: async (k) => storage.get(k),
    setItem: async (k, v) => storage.set(k, v),
  },
  'expo-constants': {},
  'expo-device': {},
  'expo-notifications': {},
  'react-native': { Platform: { OS: 'ios' } },
  'firebase/functions': {
    getFunctions: () => ({}),
    httpsCallable: () => async (data) => {
      if (offline) throw Error('offline');
      calls.push({ ...data });
    },
  },
  '../firebase/config': config,
};
const api = {};
runInNewContext(js, { require: (n) => modules[n], exports: api, crypto: webcrypto, Uint8Array });
console.log('START T30/T38 simulated SDK, storage, callable and auth changes');
const deferred = Promise.withResolvers(),
  entered = Promise.withResolvers();
const pending = api.registerExpoPushToken('alice', async () => {
  entered.resolve();
  return deferred.promise;
});
await entered.promise;
await api.invalidateCurrentExpoPushToken('alice');
deferred.resolve('synthetic');
await pending;
assert.equal(calls.length, 0);
await api.registerExpoPushToken('alice', async () => 'token1');
offline = true;
assert.equal(await api.invalidateCurrentExpoPushToken('alice'), false);
config.auth.currentUser = { uid: 'bob' };
await api.registerExpoPushToken('bob', async () => 'token2');
assert.equal(calls.length, 1);
offline = false;
await api.registerExpoPushToken('bob', async () => 'token2');
assert.deepEqual(
  calls.map((c) => [c.uid, c.action]),
  [
    ['alice', 'register'],
    ['alice', 'disable'],
    ['bob', 'register'],
  ],
);
assert.ok(calls[1].sequence < calls[2].sequence);
await api.registerExpoPushToken('bob', async () => null);
assert.equal(calls.at(-1).action, 'disable');
await api.registerExpoPushToken('bob', async () => {
  throw Error('SDK unavailable');
});
assert.equal(calls.length, 4);
console.log(
  'PASS T30 delayed, offline logout, reconnect, account switch, denied permission, SDK failure exit=0',
);
const app = readFileSync('App.tsx', 'utf8'),
  registration = readFileSync('src/context/PushTokenRegistration.tsx', 'utf8');
assert.doesNotMatch(
  app + source + registration,
  /addNotificationResponseReceivedListener|getLastNotificationResponse|useLastNotificationResponse/,
);
assert.doesNotMatch(app, /<NavigationContainer[^>]*linking=/);
console.log(
  'PASS T37/T38 static response routing closed for all payloads, authentication and startup states exit=0',
);
