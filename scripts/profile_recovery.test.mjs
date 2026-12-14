import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import renderer from 'react-test-renderer';
import ts from 'typescript';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act, create } = renderer;
const pass = ({ children }) => children;
const native = new Proxy({}, { get: (_, name) => String(name) });
let uid = 'first';
let sessionGeneration = 1,
  summary = { accepted: true, action: 'none', generation: 0, until: null };
let access, profile, observed;
const subscriptions = (record) => (id, next, error) => {
  const listener = { id, next, error, closed: false };
  record(listener);
  return () => {
    listener.closed = true;
  };
};
function navigation() {
  return {
    Screen: () => null,
    Navigator: ({ children }) => {
      const [route, navigate] = React.useState('');
      const flatten = (nodes) =>
        React.Children.toArray(nodes).flatMap((node) =>
          node.type === React.Fragment ? flatten(node.props.children) : [node.props],
        );
      const screens = flatten(children);
      const screen = screens.find((s) => s.name === route) ?? screens[0];
      if (screen.children) return screen.children({ navigation: { navigate } });
      return React.createElement(screen.component, { navigation: { navigate } });
    },
  };
}
const mocks = {
  SafetyScreen: { useSafety: () => summary, SafetyScreen: 'SafetyScreen' },
  react: React,
  'react-native': native,
  '@react-navigation/native': { NavigationContainer: pass },
  '@react-navigation/native-stack': { createNativeStackNavigator: navigation },
  '@react-navigation/bottom-tabs': { createBottomTabNavigator: navigation },
  'react-native-safe-area-context': { SafeAreaProvider: pass, SafeAreaView: pass },
  'expo-status-bar': { StatusBar: () => null },
  AuthContext: {
    AuthProvider: pass,
    useAuth: () => ({ currentUser: { uid }, loading: false, sessionGeneration }),
  },
  config: { hasFirebaseConfig: () => true },
  theme: { colors: {} },
  accountDeletionRepository: {
    listenDeletionRequest: subscriptions((v) => {
      access = v;
    }),
  },
  profileRepository: {
    listenProfile: subscriptions((v) => {
      profile = v;
    }),
  },
  UnreadContext: { UnreadProvider: pass, useUnreadCounts: () => ({ totalUnreadCount: 0 }) },
};
function load(file) {
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: {
      jsx: ts.JsxEmit.React,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(
    exports,
    (id) => mocks[id] ?? mocks[id.split('/').at(-1)] ?? native,
  );
  return exports;
}
let snapshotArgs;
mocks['firebase/firestore'] = {
  doc: () => ({}),
  onSnapshot: (...args) => {
    snapshotArgs = args;
    return () => {};
  },
};
mocks.firestoreHelpers = { getConfiguredDb: () => ({}) };
let observations = [];
const repository = load('src/repositories/profileRepository.ts');
repository.listenProfile(
  uid,
  (value) => observations.push(value),
  (err) => observations.push(err),
);
const missing = { exists: () => false, metadata: { fromCache: true, hasPendingWrites: false } };
snapshotArgs[2](missing);
assert.deepEqual(observations, []);
snapshotArgs[2]({ ...missing, metadata: { fromCache: false, hasPendingWrites: false } });
const denial = new Error('permission denied');
snapshotArgs[3](denial);
assert.deepEqual(observations, [null, denial]);
const context = load('src/context/ProfileContext.tsx');
mocks.ProfileContext = context;
mocks.PushTokenRegistration = {
  PushTokenRegistration: () => {
    observed = context.useCurrentProfile();
    return null;
  },
};
const App = load('App.tsx').default;
let tree;
await act(() => {
  tree = create(React.createElement(App));
});
const state = (status, expected = null) => {
  assert.equal(observed.status, status);
  assert.deepEqual(observed.profile, expected);
};
const has = (type) => tree.root.findAllByType(type).length > 0;
const button = (title) =>
  tree.root.findAllByType('Button').find((node) => node.props.title === title);
state('loading');
await act(() => access.next(null));
state('loading');
await act(() => profile.next(null));
state('missing');
assert.ok(has('OnboardingScreen') && button('Delete account'));
await act(() => profile.next({ uid, displayName: 'Incomplete' }));
assert.ok(has('OnboardingScreen') && button('Delete account'));
await act(() => observed.retry());
await act(() => access.next(null));
await act(() => profile.error(new Error('denied')));
state('error');
assert.ok(!has('OnboardingScreen'));
await act(() => button('Delete account').props.onPress());
assert.ok(has('AccountDeletionScreen'));
await act(() => observed.retry());
await act(() => access.next(null));
const complete = {
  uid,
  displayName: 'A',
  nativeLang: 'ja',
  targetLang: 'en',
  level: 'A1',
  learningGoal: 'talk',
  bio: 'Hi',
};
await act(() => profile.next(complete));
state('ready', complete);
assert.ok(has('DiscoverScreen'));
const stale = profile;
await act(() => profile.error(new Error('listener terminated')));
state('error');
assert.ok(!has('DiscoverScreen'));
await act(() => stale.next(complete));
state('error');
await act(() => observed.retry());
await act(() => access.next(null));
await act(() => profile.next(complete));
state('ready', complete);
for (const status of ['processing', 'retryable_failed', 'permanently_failed', 'completed']) {
  await act(() => access.next({ status }));
  state('restricted');
  assert.ok(!has('DiscoverScreen') && !has('OnboardingScreen'));
}
await act(() => access.next({ status: 'cancelled' }));
state('loading');
await act(() => profile.next(complete));
assert.ok(has('DiscoverScreen'));
const old = profile;
uid = 'second';
await act(() => tree.update(React.createElement(App)));
state('loading');
assert.ok(old.closed && !has('DiscoverScreen'));
await act(() => old.next(complete));
state('loading');
await act(() => access.next(null));
assert.equal(profile.id, uid);
await act(() => profile.next(null));
state('missing');
const updateSummary = async (value) => {
  summary = value;
  await act(() => tree.update(React.createElement(App)));
};
const safety = () => tree.root.findByType('SafetyScreen').props;
const warning = { accepted: true, action: 'warn', generation: 1, until: null };
await updateSummary(warning);
await act(() => safety().onContinue());
assert.ok(!has('SafetyScreen'));
sessionGeneration++;
await updateSummary(warning);
assert.ok(has('SafetyScreen'));
await act(() => safety().onContinue());
await updateSummary({ ...warning, generation: 2 });
assert.ok(has('SafetyScreen'));
for (const value of [null, { action: 'unavailable', generation: 0, until: null }]) {
  sessionGeneration++;
  await updateSummary(value);
  assert.equal(safety().state.action, value?.action ?? 'checking');
  assert.ok(!has('DiscoverScreen') && !has('OnboardingScreen'));
  await act(() => safety().onDelete());
  assert.ok(has('AccountDeletionScreen'));
}
console.log('PASS R1-T22 R1-T23 warning reset and deletion navigation');
await act(() => tree.unmount());
console.log(
  'PASS profile loading, missing, initial error, retry, stale snapshot, account restriction, cancellation, deletion navigation and UID switch',
);
