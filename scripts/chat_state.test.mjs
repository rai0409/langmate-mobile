import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import renderer from 'react-test-renderer';
import ts from 'typescript';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act, create } = renderer;
let user = { uid: 'alice' },
  listener,
  finishHistory;
const calls = [];
const esm = ts.transpileModule(readFileSync('src/screens/ChatScreen.tsx', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
}).outputText;
const profile = { uid: 'alice' };
const sendAttempts = new Map();
const modules = {
  '@react-navigation/elements': { useHeaderHeight: () => 64 },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 20 }) },
  inputLimits: { MESSAGE_TEXT_MAX: 2000 },
  firestoreOrder: { compareFirestoreIds: (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) },
  react: React,
  '@react-navigation/native': { useIsFocused: () => true },
  'react-native': new Proxy(
    { StyleSheet: { create: (s) => s }, Platform: { OS: 'android' } },
    { get: (o, k) => o[k] ?? String(k) },
  ),
  AuthContext: { useAuth: () => ({ currentUser: user, sendAttempts }) },
  ProfileContext: { useCurrentProfile: () => ({ profile }) },
  config: { hasFirebaseConfig: () => true },
  theme: { colors: {}, typography: {}, spacing: {}, radius: {} },
  messageRepository: {
    MESSAGES_QUERY_LIMIT: 2,
    listenMessages: (id, next, error) => {
      listener = { id, next, error, closed: false };
      const l = listener;
      return () => {
        l.closed = true;
      };
    },
    olderMessages: () =>
      new Promise((resolve) => {
        finishHistory = resolve;
      }),
    allocateMessageId: () => 'id-' + Math.random(),
    sendMessage: async (...args) => {
      calls.push(args);
      if (calls.length === 1) throw new Error('Response unavailable');
    },
  },
  matchRepository: { getMatch: async () => ({ memberUids: ['alice', 'bob'] }) },
  profileRepository: { getProfile: async () => null },
  safetyRepository: { listenBlocksForUser: () => () => {} },
  memberStateRepository: { markMatchRead: async () => {} },
  logging: { logDevError: () => {} },
  notify: { notify: () => {} },
  errorMessage: { getErrorMessage: (e) => e.message },
};
const out = {};
new Function('require', 'exports', esm)(
  (name) =>
    modules[name] ??
    modules[name.split('/').pop()] ?? { [name.split('/').pop()]: name.split('/').pop() },
  out,
);
const navigation = { setOptions: () => {} };
const view = (id) =>
  React.createElement(out.ChatScreen, { route: { params: { matchId: id } }, navigation });
const msg = (n) => ({ id: String(n), fromUid: 'bob', text: 'Synthetic', createdAt: n });
let root;
await act(async () => {
  root = create(view('one'));
});
const list = () => root.root.findByType('FlatList');
const ids = () => list().props.data.map((m) => m.id);
await act(async () => listener.next([msg(2), msg(3)], false));
await act(async () => listener.next([msg(3), msg(4)], false));
assert.deepEqual(ids(), ['4', '3', '2']);
await act(async () => {
  void list().props.ListFooterComponent.props.onPress();
});
await act(async () => finishHistory([msg(1)]));
assert.deepEqual(ids(), ['4', '3', '2', '1']);
await act(async () => listener.next([msg(8), msg(9)], false));
assert.deepEqual(ids(), ['9', '8']);
assert.ok(list().props.ListFooterComponent);
const old = listener;
await act(async () => {
  root.update(view('two'));
});
assert.ok(old.closed);
await act(async () => old.next([msg(8)], false));
assert.deepEqual(ids(), []);
await act(async () => listener.next([msg(5)], true));
assert.deepEqual(ids(), []);
await act(async () => listener.next([msg(5)], false));
assert.deepEqual(ids(), ['5']);
await act(async () =>
  root.root
    .findByType('TextInput')
    .props.onChangeText('日本語 🌏\n' + 'Learning together. '.repeat(80).trimEnd()),
);
const send = () =>
  root.root
    .findAllByType('Pressable')
    .find((node) => node.props.onPress?.name === 'send')
    .props.onPress();
await act(async () => {
  await Promise.all([send(), send()]);
});
assert.equal(calls.length, 1);
assert.equal(root.root.findByType('TextInput').props.editable, false);
assert.equal(root.root.findByType('TextInput').props.accessibilityLabel, 'Message');
assert.ok(
  root.root
    .findAllByType('Pressable')
    .some((n) => n.props.accessibilityLabel === 'Retry' && !n.props.disabled),
);
assert.equal(root.root.findAllByType('LearningSupportBar').length, 0);
await act(async () => root.update(view('another')));
await act(async () => root.update(view('two')));
assert.equal(
  root.root.findByType('TextInput').props.value,
  '日本語 🌏\n' + 'Learning together. '.repeat(80).trimEnd(),
);
await act(async () => {
  await send();
});
assert.equal(calls.length, 2);
assert.deepEqual(calls[0], calls[1]);
assert.equal(root.root.findByType('TextInput').props.value, '');
assert.ok(
  root.root
    .findAllByType('Pressable')
    .some((n) => n.props.accessibilityLabel === 'Send' && n.props.disabled),
);
// A new operation takes ownership when the user retries after re-entry.
let finishOld;
modules.messageRepository.sendMessage = () =>
  new Promise((resolve) => {
    finishOld = resolve;
  });
await act(async () => root.root.findByType('TextInput').props.onChangeText('pending'));
let slow;
await act(async () => {
  slow = send();
});
await act(async () => root.update(view('another')));
await act(async () => root.update(view('two')));
modules.messageRepository.sendMessage = async () => {
  throw new Error('unavailable');
};
await act(async () => send());
const key = JSON.stringify(['alice', 'two']);
const newer = sendAttempts.get(key);
assert.ok(newer);
await act(async () => {
  finishOld();
  await slow;
});
assert.equal(sendAttempts.get(key), newer);
modules.messageRepository.sendMessage = async () => {
  throw Object.assign(new Error('access lost'), { code: 'permission-denied' });
};
await act(async () => send());
assert.equal(sendAttempts.size, 0);
assert.equal(root.root.findByType('TextInput').props.value, '');
await act(async () => root.root.findByType('TextInput').props.onChangeText('a'.repeat(2001)));
await act(async () => send());
assert.equal(sendAttempts.size, 0);
console.log('PASS R2-T09/T13/T14 reentry, stale success, definitive denial, excessive input');
let attempts = 0;
let denial = false;
const scheduled = new Map();
const realTimer = globalThis.setTimeout;
const realClear = globalThis.clearTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (![1000, 2000, 4000].includes(ms)) return realTimer(fn, ms, ...args);
  const id = Symbol();
  scheduled.set(id, fn);
  return id;
};
globalThis.clearTimeout = (id) => {
  if (!scheduled.delete(id)) realClear(id);
};
try {
  modules.memberStateRepository.markMatchRead = async () => {
    attempts++;
    throw Object.assign(new Error(), {
      code: denial ? 'functions/permission-denied' : 'functions/unavailable',
    });
  };
  await act(async () => listener.next([msg(6)], false));
  await act(async () => list().props.onViewableItemsChanged({ viewableItems: [{ item: msg(6) }] }));
  for (const delay of [1, 2, 4]) {
    assert.equal(scheduled.size, 1, 'retry step ' + delay);
    const [id, fn] = [...scheduled][0];
    scheduled.delete(id);
    await act(async () => fn());
  }
  assert.equal(attempts, 4);
  assert.equal(scheduled.size, 0);
  denial = true;
  const retryButton = root.root
    .findAllByType('AppButton')
    .find((n) => n.props.title === 'Retry read receipt');
  await act(async () => retryButton.props.onPress());
  assert.equal(attempts, 5);
  assert.equal(scheduled.size, 0);
  console.log('PASS R1 read recovery, three retries, manual retry, no permission retry');
} finally {
  globalThis.setTimeout = realTimer;
  globalThis.clearTimeout = realClear;
}
await act(async () => listener.error(new Error('Access lost')));
assert.deepEqual(ids(), []);
user = null;
await act(async () => root.update(view('two')));
assert.equal(root.toJSON(), null);
console.log(
  'PASS chat rollover, history merge, chat switch, stale listener, cache confirmation, subscription failure, logout',
);
