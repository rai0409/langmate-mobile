import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import React from 'react';
import renderer from 'react-test-renderer';
import ts from 'typescript';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const pending = new Map();
const retryLimit = {};
const retryCode = ts.transpileModule(readFileSync('src/utils/retryLimit.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
new Function('exports', retryCode)(retryLimit);
const modules = {
  '../utils/retryLimit': retryLimit,
  react: React,
  '../repositories/callSafety': {
    callSafety: (uid) => new Promise((resolve) => pending.set(uid, resolve)),
  },
};
const api = {};
const code = ts.transpileModule(readFileSync('src/screens/SafetyScreen.tsx', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
}).outputText;
new Function('require', 'exports', code)((key) => modules[key], api);
function Screen({ uid }) {
  return api.useSafety(uid)?.action ?? 'waiting';
}
const view = (uid) => React.createElement(Screen, { uid });
let root;
await renderer.act(async () => {
  root = renderer.create(view('one'));
});
await renderer.act(async () => pending.get('one')({ action: 'ban', generation: 1 }));
assert.equal(root.toJSON(), 'ban');
await renderer.act(async () => root.update(view('two')));
assert.equal(root.toJSON(), 'waiting');
await renderer.act(async () => root.update(view('three')));
await renderer.act(async () => pending.get('two')({ action: 'suspend' }));
assert.equal(root.toJSON(), 'waiting');
await renderer.act(async () => pending.get('three')({ action: 'warn', generation: 1 }));
assert.equal(root.toJSON(), 'warn');
await renderer.act(async () => root.unmount());
console.log('PASS T47 switched session and stale response');
for (const name of ['admin', 'seed']) {
  const outcome = spawnSync(process.execPath, ['scripts/moderation_' + name + '.mjs'], {
    env: { PAIRCHI_ENV: 'production' },
    encoding: 'utf8',
  });
  assert.notEqual(outcome.status, 0);
  assert.match(outcome.stderr, /local demo/i);
}
console.log('PASS T49 non-development refused');
const sessionView = (uid, session) => React.createElement(() => null, { uid, session });
function Status({ uid, session }) {
  return api.useSafety(uid, session)?.action ?? 'waiting';
}
const update = async (uid, session) =>
  renderer.act(async () =>
    root.update(React.createElement(Status, sessionView(uid, session).props)),
  );
await renderer.act(async () => {
  root = renderer.create(null);
});
await update('a', 1);
await renderer.act(async () => pending.get('a')({ action: 'warn', generation: 1 }));
assert.equal(root.toJSON(), 'warn');
await update('a', 2);
assert.equal(root.toJSON(), 'waiting');
const stale = pending.get('a');
await update('b', 3);
await update('a', 4);
await renderer.act(async () => stale({ action: 'none', generation: 0 }));
assert.equal(root.toJSON(), 'waiting');
await renderer.act(async () => pending.get('a')({ action: 'ban', generation: 2 }));
assert.equal(root.toJSON(), 'ban');
await renderer.act(async () => root.unmount());
console.log('PASS R1-T21..22 same UID, ABA, late allow ignored');
let seq = 0,
  deleted = 0,
  out = 0,
  blocks = 0;
const reports = [],
  appeals = [];
Object.assign(modules, {
  'react-native': new Proxy({}, { get: (_, key) => key }),
  '../context/AuthContext': {
    useAuth: () => ({ currentUser: { uid: 'self' }, signOut: () => out++ }),
  },
  'firebase/firestore': { doc: () => ({ id: String(++seq) }), collection: () => null },
  '../repositories/firestoreHelpers': { getConfiguredDb: () => null },
  '../repositories/safetyRepository': {
    blockUser: () => blocks++,
    reportUser: (...args) => {
      reports.push(args);
      if (reports.length === 1) throw Error('lost');
    },
  },
  '../theme/theme': { fieldStyle: {} },
  '../repositories/callSafety': { callSafety: (_, data) => appeals.push(data) },
});
new Function('require', 'exports', code)((key) => modules[key], api);
const ui = (action, extra = {}) =>
  React.createElement(api.SafetyScreen, {
    state: { action, generation: action === 'ban' ? 1 : 0 },
    onDelete: () => deleted++,
    ...extra,
  });
await renderer.act(async () => {
  root = renderer.create(ui('checking'));
});
const press = async (title) =>
  renderer.act(async () => {
    await root.root.findByProps({ title }).props.onPress();
  });
for (const state of ['checking', 'unavailable']) {
  await renderer.act(async () => root.update(ui(state)));
  await press('Sign out');
  await press('Manage account deletion');
  assert.equal(root.root.findAllByProps({ title: 'Continue' }).length, 0);
}
assert.equal(deleted, 2);
assert.equal(out, 2);
await renderer.act(async () => root.update(ui('ban')));
const enter = async (i, value) =>
  renderer.act(async () => root.root.findAllByType('TextInput')[i].props.onChangeText(value));
await enter(0, 'content');
await enter(1, 'left');
await press('Report account');
await press('Report account');
await enter(1, 'right');
await press('Report account');
await press('Submit appeal');
assert.equal(reports[0][4], reports[1][4]);
assert.equal(new Set([reports[0][4], reports[2][4], appeals[0].operationId]).size, 3);
const ref = { matchId: 'pair', messageId: 'one' };
await renderer.act(async () =>
  root.update(ui('none', { key: 'chat', fixedTarget: 'peer', evidence: ref })),
);
await press('Submit message report');
await press('Block');
assert.deepEqual(reports.at(-1)[5], ref);
assert.equal(blocks, 1);
await renderer.act(async () => root.unmount());
console.log('PASS R1-T18..20,23 report ids, appeal, block, logout, deletion');
