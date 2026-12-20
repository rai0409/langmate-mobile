import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import renderer from 'react-test-renderer';
import ts from 'typescript';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act, create } = renderer;
function compile(path, modules = {}) {
  const js = ts.transpileModule(readFileSync('src/' + path, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const out = {};
  new Function('require', 'exports', js)((name) => {
    assert.ok(Object.hasOwn(modules, name), name);
    return modules[name];
  }, out);
  return out;
}

async function observe(reenter) {
  const currentUser = { uid: 'left' };
  const sendAttempts = new Map();
  const transport = [];
  const { promise, resolve } = Promise.withResolvers();
  const limits = compile('config/inputLimits.ts');
  const { sendMessage } = compile('repositories/messageRepository.ts', {
    './callSafety': {
      callSafety: (uid, input) => {
        transport.push([uid, input]);
        return promise;
      },
    },
    './firestoreHelpers': {},
    'firebase/firestore': {},
    '../config/inputLimits': limits,
  });
  let incoming;
  let focused = true;
  const { ChatScreen } = compile('screens/ChatScreen.tsx', {
    react: React,
    'react-native': {
      StyleSheet: { create: (v) => v },
      Platform: { OS: 'web' },
      FlatList: 'FlatList',
      KeyboardAvoidingView: 'KeyboardAvoidingView',
      Pressable: 'Pressable',
      Text: 'Text',
      TextInput: 'TextInput',
      View: 'View',
    },
    '@react-navigation/native': { useIsFocused: () => focused },
    '@react-navigation/elements': { useHeaderHeight: () => 64 },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0 }) },
    '../context/AuthContext': { useAuth: () => ({ currentUser, sendAttempts }) },
    '../context/ProfileContext': { useCurrentProfile: () => ({ profile: null }) },
    '../firebase/config': { hasFirebaseConfig: () => true },
    '../theme/theme': compile('theme/theme.ts'),
    '../config/inputLimits': limits,
    '../utils/firestoreOrder': compile('utils/firestoreOrder.ts'),
    '../repositories/messageRepository': {
      MESSAGES_QUERY_LIMIT: 100,
      sendMessage,
      allocateMessageId: () => 'm1',
      listenMessages: (id, next) => {
        assert.equal(id, 'room');
        incoming = next;
        return () => {
          incoming = undefined;
        };
      },
    },
    '../repositories/matchRepository': {
      getMatch: async () => ({ memberUids: ['left', 'right'] }),
    },
    '../repositories/profileRepository': { getProfile: async () => ({ uid: 'right' }) },
    '../repositories/safetyRepository': { listenBlocksForUser: () => () => {} },
    '../components/AppButton': { AppButton: 'AppButton' },
    '../components/ProfileAvatar': {},
    './SafetyScreen': {},
    '../services/matchingService': {},
    '../repositories/memberStateRepository': {},
    '../utils/errorMessage': {},
    '../utils/logging': {},
    '../utils/notify': {},
  });
  const navigation = { setOptions: () => {} };
  const view = () =>
    React.createElement(ChatScreen, { route: { params: { matchId: 'room' } }, navigation });
  let root, slow;
  await act(async () => {
    root = create(view());
  });
  const input = () => root.root.findByType('TextInput').props;
  const button = () => root.root.findByType('Pressable').props;
  try {
    await act(async () => incoming([], false));
    await act(async () => input().onChangeText('hello'));
    await act(async () => {
      slow = button().onPress();
    });
    assert.deepEqual(transport, [
      ['left', { kind: 'message', matchId: 'room', messageId: 'm1', text: 'hello' }],
    ]);
    assert.equal(button().accessibilityState.busy, true);
    assert.equal(sendAttempts.size, 1);
    if (reenter) {
      focused = false;
      await act(async () => root.update(view()));
      assert.equal(incoming, undefined);
      assert.equal(root.root.findAllByType('TextInput').length, 0);
      focused = true;
      await act(async () => root.update(view()));
    }
    await act(async () =>
      incoming([{ id: 'm1', fromUid: 'left', text: 'hello', createdAt: 1, sentAt: 1 }], false),
    );
    await act(async () => {
      resolve(true);
      await slow;
    });
    // A confirmed listener event also forces a render of the current session.
    await act(async () =>
      incoming([{ id: 'm1', fromUid: 'left', text: 'hello', createdAt: 1, sentAt: 1 }], false),
    );
    assert.deepEqual(
      root.root.findByType('FlatList').props.data.map((m) => m.id),
      ['m1'],
    );
    assert.equal(sendAttempts.size, 0);
    assert.equal(transport.length, 1);
    return {
      draft: input().value,
      editable: input().editable,
      action: button().accessibilityLabel,
    };
  } finally {
    await act(async () => {
      resolve(true);
      await slow;
      root.unmount();
    });
  }
}
test('CHAT-01 completed send after reentry releases the composer without a retry', async () => {
  const clear = { draft: '', editable: true, action: 'Send' };
  assert.deepEqual(await observe(false), clear, 'control without leaving');
  assert.deepEqual(await observe(true), clear, 'PR10 same operation acknowledged after reentry');
});
