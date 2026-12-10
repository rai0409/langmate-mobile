import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import renderer from 'react-test-renderer';
import ts from 'typescript';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act, create } = renderer;
let user = { uid: 'owner' },
  window,
  fail;
let states = new Map(),
  value;
const mocks = {
  react: React,
  AuthContext: { useAuth: () => ({ currentUser: user }) },
  config: { hasFirebaseConfig: () => true },
  logging: { logDevError: () => {} },
  matchRepository: {
    listenMatchesForUser: (_, next, error) => {
      window = next;
      fail = error;
      return () => {};
    },
  },
  memberStateRepository: {
    listenMemberState: (id, _, next, error) => {
      states.set(id, { next, error });
      return () => states.delete(id);
    },
  },
};
const out = {};
new Function(
  'require',
  'exports',
  ts.transpileModule(readFileSync('src/context/UnreadContext.tsx', 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  }).outputText,
)((name) => mocks[name] ?? mocks[name.split('/').pop()], out);
function Probe() {
  value = out.useUnreadCounts();
  return null;
}
const view = () => React.createElement(out.UnreadProvider, {}, React.createElement(Probe));
let root;
await act(async () => {
  root = create(view());
});
const all = Array.from({ length: 101 }, (_, i) => ({
  matchId: 'm' + i,
  unreadCount: i === 100 ? 9 : 0,
  updatedAt: i === 100 ? undefined : 101 - i,
}));
await act(async () => window(all.slice(0, 50)));
assert.equal(states.size, 50);
assert.equal(all[100].unreadCount, 9);
assert.ok(!states.has('m100'));
assert.equal(value.recentUnreadCount, 0);
await act(async () => states.get('m1').next({ unreadCount: 4 }));
assert.equal(value.recentUnreadCount, 4);
const prior = states.get('m1');
await act(async () => prior.error(new Error()));
assert.equal(value.recentUnreadCount, 0);
await act(async () => window(all.slice(2, 52)));
await act(async () => prior.next({ unreadCount: 10 }));
assert.equal(value.recentUnreadCount, 0);
await act(async () => fail(new Error()));
assert.equal(states.size, 0);
assert.equal(value.recentUnreadCount, 0);
user = { uid: 'other' };
await act(async () => root.update(view()));
await act(async () => prior.next({ unreadCount: 100 }));
assert.equal(value.recentUnreadCount, 0);
await act(async () => root.unmount());
console.log(
  'PASS R1 101 matches with unread only outside recent 50, legacy omission, failed subscription, stale callbacks and UID change',
);
