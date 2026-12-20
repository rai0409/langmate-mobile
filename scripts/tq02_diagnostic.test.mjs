import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import renderer from 'react-test-renderer';
import ts from 'typescript';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const fallback = 'Please check the entered information.';
const marker = '合成相談文';
const stamp = '2026-01-01T02:03:04.005Z';
class Clock extends Date {
  constructor(...args) {
    super(...(args.length ? args : [stamp]));
  }
}

function fixture(dev, modules = {}) {
  const events = [];
  const output = new Proxy(
    {},
    {
      get:
        (_, key) =>
        (...args) =>
          events.push([key, ...args]),
    },
  );
  const forbidden = () => {
    events.push(['transport']);
    assert.fail('unexpected transport');
  };
  function dependency(key) {
    if (key.endsWith('/retryLimit')) return (modules.retry ??= load('utils/retryLimit.ts'));
    assert.ok(Object.hasOwn(modules, key), key);
    return modules[key];
  }
  function load(path) {
    const { outputText } = ts.transpileModule(readFileSync('src/' + path, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
      },
    });
    const api = {};
    new Function(
      'exports',
      'require',
      '__DEV__',
      'console',
      'Date',
      'fetch',
      'XMLHttpRequest',
      'WebSocket',
      outputText,
    )(api, dependency, dev, output, Clock, forbidden, forbidden, forbidden);
    return api;
  }
  const logging = load('utils/errorLogging.ts');
  modules['./errorLogging'] = modules['../utils/errorLogging'] = logging;
  modules['./errorMessage'] = load('utils/errorMessage.ts');
  modules.react = React;
  modules['react-native'] = {
    Button: 'Button',
    Text: 'Text',
    TextInput: 'Input',
    View: 'View',
    ScrollView: 'Scroll',
    Platform: { OS: 'ios' },
    KeyboardAvoidingView: 'Keyboard',
    StyleSheet: { create: (s) => s },
  };
  modules['../theme/theme'] = { colors: {}, spacing: {}, typography: {} };
  modules['../utils/notify'] = load('utils/notify.ts');
  return { load, events, ...logging, ...modules['./errorMessage'], ...modules['../utils/notify'] };
}

function expected(category) {
  return { category, timestamp: stamp };
}

function checkDiagnostic(actual, category) {
  assert.deepEqual(Reflect.ownKeys(actual).sort(), ['category', 'timestamp']);
  assert.deepEqual(actual, expected(category));
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected(category));
}

test('DIAG-01 categories, safe messages and exact development/production outputs', () => {
  const examples = [
    ['invalid_credentials', 'auth/wrong-password', 'Email or password is incorrect.'],
    ['email_in_use', 'auth/email-already-in-use', 'An account already exists for that email.'],
    ['weak_password', 'auth/weak-password', 'Please use a stronger password.'],
    ['permission_denied', 'permission-denied', 'You do not have permission to do that.'],
    ['unauthenticated', 'auth/user-token-expired', 'Please sign in again.'],
    ['not_found', 'not-found', 'That item could not be found.'],
    ['unavailable', 'unavailable', 'Service is temporarily unavailable. Please try again.'],
    ['timeout', 'deadline-exceeded', 'The request timed out. Please try again.'],
    [
      'network',
      'auth/network-request-failed',
      'Network connection failed. Please check your connection.',
    ],
    ['validation', 'functions/invalid-argument', fallback],
    ['unknown', 'synthetic', 'Something went wrong. Please try again.'],
  ];
  for (const dev of [true, false]) {
    const api = fixture(dev);
    for (const [category, code, message] of examples) {
      const error = { code };
      assert.equal(api.classifyError(error), category);
      assert.equal(api.getSafeErrorMessage(error), message);
      checkDiagnostic(api.getDeveloperDiagnostic(error), category);
      checkDiagnostic(api.logAppError('ctx', error), category);
      assert.deepEqual(
        api.events.splice(0),
        dev ? [['warn', '[Pairchi:error]', expected(category)]] : [],
      );
    }
  }
});

test('DIAG-02 opaque metadata, free text, cycles and unknown inputs', () => {
  const api = fixture(true);
  const meta = {
    uid: 'MockActor',
    aliases: [{ peer: 'OtherAlias', nested: [marker, 's@example.test'] }],
    [marker]: true,
  };
  meta.loop = meta;
  const error = Object.assign(new Error(marker.repeat(5000)), {
    code: 'custom/' + marker,
    name: 'AliasName',
    stack: 'Trace ' + marker,
    details: meta,
  });
  for (const value of [
    error,
    meta,
    null,
    undefined,
    42,
    10n,
    Symbol(marker),
    [marker],
    { code: meta, name: meta, message: meta },
    Object.create(null),
    {
      get code() {
        throw Error(marker);
      },
    },
  ]) {
    const direct = api.getDeveloperDiagnostic(value, 'ctx' + marker, meta);
    const logged = api.logAppError('ctx' + marker, value, meta);
    checkDiagnostic(direct, 'unknown');
    checkDiagnostic(logged, 'unknown');
    assert.deepEqual(api.events, [['warn', '[Pairchi:error]', expected('unknown')]]);
    assert.doesNotMatch(
      JSON.stringify([direct, logged, api.events]),
      /合成相談文|MockActor|OtherAlias|s@example|AliasName|Trace/,
    );
    api.events.length = 0;
  }
  const opaque = {
    get trace() {
      return assert.fail('metadata was read');
    },
  };
  checkDiagnostic(api.getDeveloperDiagnostic(null, undefined, opaque), 'unknown');
  assert.deepEqual(api.events, []);
});

test('DIAG-03 validation allows only exact local input explanations', () => {
  const api = fixture(false);
  const limits = api.load('config/inputLimits.ts');
  assert.equal(limits.MESSAGE_TEXT_MAX, 2000);
  assert.equal(limits.REPORT_DETAILS_MAX, 2000);
  const fixed = [
    'Message text is empty. Write something before sending.',
    'Message text must be 2000 characters or fewer.',
    'Report details must be 2000 characters or fewer.',
  ];
  for (const format of [api.getSafeErrorMessage, api.getErrorMessage, api.errorMessage]) {
    for (const message of fixed) assert.equal(format(new Error(message)), message);
    for (const value of [
      { code: 'functions/invalid-argument', message: marker },
      new Error('validation ' + marker),
      'required ' + marker,
      ...fixed.map((text) => new Error(text + marker)),
      'Report details must be 999999 characters or fewer.',
    ]) {
      assert.equal(api.classifyError(value), 'validation');
      assert.equal(format(value), fallback);
    }
  }
  assert.deepEqual(api.events, []);
});

async function render(component, props) {
  let root;
  await renderer.act(async () => {
    root = renderer.create(React.createElement(component, props));
  });
  return {
    find: (props) => root.root.findByProps(props).props,
    press: (title) =>
      renderer.act(async () => {
        await root.root.findByProps({ title }).props.onPress();
      }),
    close: () => renderer.act(async () => root.unmount()),
  };
}

test('DIAG-04 sign-in alert keeps local prompts and drops external validation text', async () => {
  let attempts = 0;
  const signIn = async () => {
    attempts++;
    throw Object.assign(new Error(marker), { code: 'functions/invalid-argument' });
  };
  const api = fixture(true, {
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
    '../components/PolicyPanel': { PolicyPanel: 'Policy' },
    '../components/AppButton': { AppButton: 'Button' },
    '../components/AppTextInput': { AppTextInput: 'Input' },
    '../context/AuthContext': { useAuth: () => ({ signIn }) },
  });
  const view = await render(api.load('screens/AuthScreen.tsx').AuthScreen);
  const enter = (label) => renderer.act(async () => view.find({ label }).onChangeText('synthetic'));
  const alert = () => view.find({ accessibilityRole: 'alert' }).children;
  try {
    await view.press('Sign in');
    assert.equal(alert(), 'Please enter your email address.');
    await enter('Email');
    await view.press('Sign in');
    assert.equal(alert(), 'Please enter your password.');
    assert.equal(attempts, 0);
    await enter('Password');
    await view.press('Sign in');
    assert.equal(attempts, 1);
    assert.deepEqual(api.events, [['warn', '[Pairchi:error]', expected('validation')]]);
    assert.equal(alert(), fallback);
  } finally {
    await view.close();
  }
});

test('DIAG-05 retry time requires local formatting and authentic error identity', async () => {
  let failure;
  const currentUser = { uid: 'actor' };
  const api = fixture(false, {
    '../firebase/config': { auth: { currentUser }, firebaseApp: {} },
    'firebase/functions': {
      getFunctions: () => ({}),
      httpsCallable: () => async () => {
        throw failure;
      },
    },
    '../context/AuthContext': { useAuth: () => ({ currentUser }) },
    'firebase/firestore': { doc: () => ({ id: 'operation' }), collection: () => null },
    '../repositories/firestoreHelpers': { getConfiguredDb: () => null },
    '../repositories/callSafety': {},
    '../repositories/safetyRepository': {
      reportUser: async () => {
        throw failure;
      },
    },
  });
  const { callSafety } = api.load('repositories/callSafety.ts');
  const retryAt = Date.parse(stamp);
  const text = 'Limit reached. Retry after ' + new Date(retryAt).toLocaleString();
  const getError = async (value, code = 'functions/resource-exhausted') => {
    failure = { code, details: { retryAt: value } };
    return callSafety('actor', {}).then(
      () => assert.fail('unexpected success'),
      (e) => e,
    );
  };
  const local = await getError(retryAt);
  assert.equal(api.getErrorMessage(local), text);
  const view = await render(api.load('screens/SafetyScreen.tsx').SafetyScreen, {
    fixedTarget: 'peer',
    state: { action: 'none', generation: 0 },
  });
  const report = async (error) => {
    failure = error;
    await view.press('Report account');
    return view.find({ accessibilityLiveRegion: 'polite' }).children;
  };
  try {
    assert.equal(await report(local), text);
    assert.equal(
      await report(new Error('Limit reached ' + marker)),
      'Result unknown. Retry with the same details.',
    );
    local.message = marker;
    assert.equal(api.getErrorMessage(local), text);
    assert.equal(await report(local), text);
    for (const fake of [
      new Error('Limit reached. Retry after 123456789'),
      new Error(text),
      await getError(String(retryAt)),
      await getError(-1),
      await getError(Infinity),
      await getError(9e15),
      await getError(retryAt, 'functions/permission-denied'),
    ]) {
      assert.doesNotMatch(api.getErrorMessage(fake), /Limit reached|合成相談文/);
    }
    assert.deepEqual(api.events, []);
  } finally {
    await view.close();
  }
});
