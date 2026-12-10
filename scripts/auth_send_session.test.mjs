import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import renderer from 'react-test-renderer';
import ts from 'typescript';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let authChanged, deletionChanged, context;
const provider = {};
const code = ts.transpileModule(readFileSync('src/context/AuthContext.tsx', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
}).outputText;
const modules = {
  react: React,
  'firebase/auth': {
    onAuthStateChanged: (_, cb) => {
      authChanged = (user) => {
        modules['../firebase/config'].auth.currentUser = user;
        cb(user);
      };
      return () => {};
    },
  },
  '../firebase/config': { auth: {}, hasFirebaseConfig: () => true },
  '../repositories/accountDeletionRepository': {
    listenDeletionRequest: (_, cb) => {
      deletionChanged = cb;
      return () => {};
    },
  },
  '../repositories/pushTokenRepository': {},
};
new Function('require', 'exports', code)((name) => modules[name], provider);
function Probe() {
  context = provider.useAuth();
  return null;
}
let root;
await renderer.act(async () => {
  root = renderer.create(
    React.createElement(provider.AuthProvider, null, React.createElement(Probe)),
  );
});
for (const next of [null, { uid: 'alice' }, { uid: 'bob' }]) {
  await renderer.act(async () => authChanged({ uid: 'alice' }));
  const old = context.sendAttempts;
  old.set('match', { id: 'old', text: 'synthetic' });
  await renderer.act(async () => authChanged(next));
  assert.equal(old.size, 0);
  assert.equal(context.sendAttempts.size, 0);
  assert.notEqual(old, context.sendAttempts);
}
const old = context.sendAttempts;
old.set('match', { id: 'old', text: 'synthetic' });
await renderer.act(async () => deletionChanged({ status: 'processing' }));
assert.equal(old.size, 0);
assert.notEqual(old, context.sendAttempts);
await renderer.act(async () => root.unmount());
console.log('PASS R2-T10/T11/T12 auth callback, logout, repeated UID, UID switch, deletion claim');
