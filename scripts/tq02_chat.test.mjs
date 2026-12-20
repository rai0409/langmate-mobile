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

const limits = compile('config/inputLimits.ts');
const theme = compile('theme/theme.ts');
const order = compile('utils/firestoreOrder.ts');
const row = (id = 'm1') => ({ id, fromUid: 'left', text: 'hello', createdAt: 1, sentAt: 1 });
const denial = { code: 'permission-denied' };
const unavailable = { code: 'unavailable' };

async function chat(t, getProfile = async () => ({ uid: 'right' })) {
  let authChanged, deletion, context, root, blocks, history;
  const calls = [],
    alerts = [],
    requests = [];
  let focused = true,
    room = 'one',
    serial = 0;
  const config = { auth: { currentUser: null }, hasFirebaseConfig: () => true };
  const provider = compile('context/AuthContext.tsx', {
    react: React,
    'firebase/auth': {
      onAuthStateChanged: (_, cb) => {
        authChanged = cb;
        return () => {};
      },
    },
    '../firebase/config': config,
    '../repositories/accountDeletionRepository': {
      listenDeletionRequest: (_, cb) => {
        deletion = cb;
        return () => {};
      },
    },
    '../repositories/pushTokenRepository': {},
  });
  const repository = compile('repositories/messageRepository.ts', {
    './callSafety': {
      callSafety: (uid, input) => {
        calls.push([uid, input]);
        const pending = Promise.withResolvers();
        requests.push(pending);
        return pending.promise;
      },
    },
    './firestoreHelpers': {},
    'firebase/firestore': {},
    '../config/inputLimits': limits,
  });
  const { ChatScreen } = compile('screens/ChatScreen.tsx', {
    react: React,
    'react-native': new Proxy(
      { StyleSheet: { create: (v) => v }, Platform: { OS: 'web' } },
      { get: (o, k) => o[k] ?? String(k) },
    ),
    '@react-navigation/native': { useIsFocused: () => focused },
    '@react-navigation/elements': { useHeaderHeight: () => 64 },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0 }) },
    '../context/AuthContext': provider,
    '../context/ProfileContext': { useCurrentProfile: () => ({ profile: null }) },
    '../firebase/config': config,
    '../theme/theme': theme,
    '../config/inputLimits': limits,
    '../utils/firestoreOrder': order,
    '../repositories/messageRepository': {
      ...repository,
      allocateMessageId: () => 'm' + ++serial,
      listenMessages: (id, next, error) => {
        const listener = { id, next, error, closed: false };
        history = listener;
        return () => {
          listener.closed = true;
        };
      },
    },
    '../repositories/matchRepository': {
      getMatch: async () => ({ memberUids: [config.auth.currentUser.uid, 'right'] }),
    },
    '../repositories/profileRepository': { getProfile },
    '../repositories/safetyRepository': {
      listenBlocksForUser: (_, next) => {
        const listener = { next, closed: false };
        blocks = listener;
        return () => {
          listener.closed = true;
        };
      },
      toBlockSets: (_, blocked) => ({
        blockedByMe: new Set(),
        blockedMe: new Set(blocked ? ['right'] : []),
      }),
      isUidBlocked: (sets, uid) => sets.blockedMe.has(uid),
    },
    '../components/AppButton': { AppButton: 'AppButton' },
    '../components/ProfileAvatar': {},
    './SafetyScreen': {},
    '../services/matchingService': {},
    '../repositories/memberStateRepository': {},
    '../utils/errorMessage': { getErrorMessage: () => 'Safe error' },
    '../utils/logging': { logDevError: () => {} },
    '../utils/notify': { notify: (title) => alerts.push(title) },
  });
  const navigation = { setOptions: () => {} };
  function Screen() {
    context = provider.useAuth();
    return React.createElement(ChatScreen, { route: { params: { matchId: room } }, navigation });
  }
  const view = () => React.createElement(provider.AuthProvider, null, React.createElement(Screen));
  const change = (uid) =>
    act(async () => {
      config.auth.currentUser = uid ? { uid } : null;
      authChanged(config.auth.currentUser);
    });
  await act(async () => {
    root = create(view());
  });
  t.after(async () => {
    await act(async () => root.unmount());
  });
  await change('left');
  const input = () => root.root.findByType('TextInput').props;
  const button = () => root.root.findByType('Pressable').props;
  const edit = (value) => act(async () => input().onChangeText(value));
  const visit = (next) =>
    act(async () => {
      focused = !!next;
      if (focused) room = next;
      root.update(view());
    });
  const press = async (double = false) => {
    const index = requests.length;
    await act(async () => {
      const callback = button().onPress;
      const done = callback();
      if (double) void callback();
      assert.equal(requests.length, index + 1);
      requests[index].done = done;
    });
    return index;
  };
  const send = async () => {
    await edit('hello');
    return press(true);
  };
  const check = (draft = '', action = 'Send', editable = true) => {
    const busy = action === 'Sending…';
    assert.deepEqual(
      [input().value, input().editable, button().accessibilityLabel, button().accessibilityState],
      [draft, editable, action, { busy, disabled: busy || !draft }],
    );
  };
  return {
    calls,
    alerts,
    check,
    press,
    send,
    edit,
    visit,
    change,
    attempts: () => context.sendAttempts,
    blocks: () => blocks,
    history: () => history,
    deletion: () => act(async () => deletion({ status: 'processing' })),
    reenter: async () => {
      await visit(null);
      await visit(room);
    },
    dismiss: () =>
      act(async () =>
        root.root
          .findAllByType('AppButton')
          .find((n) => n.props.title.includes('Dismiss draft'))
          .props.onPress(),
      ),
    rows: (rows, cached = false) => act(async () => history.next(rows, cached)),
    ids: () => root.root.findByType('FlatList').props.data.map((m) => m.id),
    finish: (index, result = true) =>
      act(async () => {
        const req = requests[index];
        if (result?.code) req.reject(result);
        else req.resolve(result);
        await req.done;
      }),
  };
}

test('CHAT-02 delayed success clears repeated reentry before any history tick', async (t) => {
  const c = await chat(t);
  await c.send();
  c.check('hello', 'Sending…', false);
  for (let i = 0; i < 3; i++) {
    await c.reenter();
    c.check('hello', 'Retry', false);
  }
  assert.deepEqual(c.calls, [
    ['left', { kind: 'message', matchId: 'one', messageId: 'm1', text: 'hello' }],
  ]);
  await c.finish(0);
  assert.equal(c.attempts().size, 0);
  c.check();
  await c.edit('next');
  await c.rows([row()]);
  c.check('next');
  await c.press();
  await c.finish(1);
  c.check();
  assert.equal(c.calls.length, 2);
  assert.equal(c.calls[1][1].messageId, 'm2');
  assert.equal(c.calls[1][1].text, 'next');
});

test('CHAT-03 history and cache cannot confirm an ambiguous request', async (t) => {
  const c = await chat(t);
  await c.send();
  await c.reenter();
  await c.rows([row()], true);
  assert.deepEqual(c.ids(), []);
  await c.rows([row()]);
  assert.deepEqual(c.ids(), ['m1']);
  await c.finish(0, unavailable);
  await c.rows(Array.from({ length: 100 }, (_, i) => row('w' + i)));
  assert.equal(c.ids().length, 100);
  assert.ok(!c.ids().includes('m1'));
  c.check('hello', 'Retry', false);
  assert.equal(c.calls.length, 1);
  assert.equal(c.attempts().size, 1);
  await c.press(true);
  assert.deepEqual(c.calls[1], c.calls[0]);
  await c.finish(1);
  c.check();
  assert.equal(c.attempts().size, 0);
  assert.equal(c.calls.length, 2);
});

test('CHAT-04 malformed result is unconfirmed and definitive denial releases restored input', async (t) => {
  const c = await chat(t);
  await c.send();
  await c.finish(0, { result: true });
  c.check('hello', 'Retry', false);
  await c.press();
  await c.reenter();
  await c.finish(1, denial);
  assert.deepEqual(c.calls[1], c.calls[0]);
  assert.deepEqual(c.alerts, ['Send status unconfirmed', 'Messaging unavailable']);
  c.check();
  assert.equal(c.attempts().size, 0);
});

test('CHAT-05 older responses cannot replace same-ID retry or identical fresh draft', async (t) => {
  const c = await chat(t);
  await c.send();
  await c.reenter();
  await c.press();
  const retry = c.attempts().get(JSON.stringify(['left', 'one']));
  assert.ok(retry);
  assert.deepEqual(c.calls[1], c.calls[0]);
  await c.finish(0);
  c.check('hello', 'Sending…', false);
  assert.equal(c.attempts().get(JSON.stringify(['left', 'one'])), retry);
  await c.reenter();
  await c.dismiss();
  await c.edit('hello');
  await c.finish(1, denial);
  c.check('hello');
  assert.equal(c.attempts().size, 0);
  assert.deepEqual(c.alerts, []);
});

test('CHAT-06 distinct room, auth ABA and deletion rotate ownership', async (t) => {
  const c = await chat(t);
  await c.send();
  await c.visit('two');
  await c.edit('different');
  await c.finish(0);
  c.check('different');
  await c.visit('one');
  c.check();
  await c.send();
  const first = c.attempts();
  await c.change(null);
  assert.equal(first.size, 0);
  await c.change('other');
  await c.send();
  const other = c.attempts();
  await c.change('left');
  assert.equal(other.size, 0);
  assert.notEqual(c.attempts(), first);
  await c.send();
  const returned = c.attempts();
  await c.finish(1, denial);
  await c.finish(2);
  c.check('hello', 'Sending…', false);
  assert.equal(returned.size, 1);
  await c.deletion();
  assert.equal(returned.size, 0);
  assert.notEqual(c.attempts(), returned);
  await c.edit('private');
  await c.finish(3, unavailable);
  c.check('private');
  assert.deepEqual(c.alerts, []);
  assert.deepEqual(
    c.calls.map(([uid]) => uid),
    ['left', 'left', 'other', 'left'],
  );
});

test('CHAT-07 only live block and permission callbacks may invalidate sends', async (t) => {
  const c = await chat(t);
  const old = c.blocks();
  await c.send();
  await c.reenter();
  assert.ok(old.closed);
  await act(async () => old.next(true));
  assert.equal(c.attempts().size, 1);
  await act(async () => c.blocks().next(true));
  assert.equal(c.attempts().size, 0);
  c.check('', 'Send', false);
  await act(async () => c.blocks().next(false));
  c.check();
  await c.send();
  await c.finish(0);
  c.check('hello', 'Sending…', false);
  await act(async () => c.history().error(denial));
  assert.equal(c.attempts().size, 0);
  c.check();
  await c.edit('new');
  await c.finish(1, denial);
  c.check('new');
  assert.deepEqual(c.alerts, []);
});

test('CHAT-08 settling while away never alerts and preserves only ambiguous delivery', async (t) => {
  const c = await chat(t);
  await c.send();
  await c.visit(null);
  assert.ok(c.blocks().closed && c.history().closed);
  await c.finish(0, unavailable);
  assert.deepEqual(c.alerts, []);
  assert.equal(c.attempts().size, 1);
  await c.visit('one');
  c.check('hello', 'Retry', false);
  await c.press();
  assert.deepEqual(c.calls[1], c.calls[0]);
  await c.visit(null);
  await c.finish(1);
  assert.equal(c.attempts().size, 0);
  await c.visit('one');
  c.check();
});

test('CHAT-09 a hidden profile must not detach the known peer block listener', async (t) => {
  let calls = 0;
  const c = await chat(t, async () => {
    if (++calls > 1) throw denial;
    return { uid: 'right' };
  });
  const old = c.blocks();
  await c.send();
  await c.reenter();
  assert.ok(old.closed && c.blocks() !== old && !c.blocks().closed);
  await act(async () => c.blocks().next(true));
  await c.finish(0, unavailable);
  assert.equal(c.attempts().size, 0);
  c.check('', 'Send', false);
});
