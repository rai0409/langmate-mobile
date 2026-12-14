import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import React from 'react';
import renderer from 'react-test-renderer';
import ts from 'typescript';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const read = (p) => readFileSync(p, 'utf8');
const policy = JSON.parse(read('functions/src/documents.json'));
const usage = JSON.parse(read('docs/data-inventory.json'));
assert.equal(policy.status, 'draft');
assert.deepEqual(usage.disabled, [
  'externalAI',
  'ads',
  'sale',
  'billing',
  'automaticTTL',
  'analyticsExport',
]);
for (const item of usage.records) {
  assert.ok(read(item.source).length && item.purpose && item.retention && item.transfer);
}
const calls = [];
const modules = {
  react: React,
  'react-native': new Proxy({}, { get: (_, k) => k }),
  '../../functions/src/documents.json': policy,
  '../repositories/callSafety': { callSafety: (...args) => calls.push(args) },
};
function load(path) {
  const code = ts.transpileModule(read(path), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  }).outputText;
  const api = {};
  new Function('require', 'exports', code)((k) => modules[k], api);
  return api;
}
const { PolicyPanel, hash } = load('src/components/PolicyPanel.tsx');
assert.equal(hash, createHash('sha256').update(JSON.stringify(policy)).digest('hex'));
for (const v of [hash, policy.version]) assert.ok(read('firestore.rules').includes(v));
for (const v of [hash, policy.version]) assert.ok(read('storage.rules').includes(v));
let root,
  done = false;
await renderer.act(async () => {
  root = renderer.create(
    React.createElement(PolicyPanel, {
      uid: 'owner',
      onAccepted: () => {
        done = true;
      },
    }),
  );
});
const send = () => root.root.findByProps({ title: '開発版の同意を記録' }).props;
for (const label of [
  '利用規約',
  'プライバシーポリシー',
  'コミュニティ指針',
  '設定・請求・問い合わせ',
]) {
  await renderer.act(async () => root.root.findByProps({ title: label }).props.onPress());
  assert.ok(root.root.findByProps({ selectable: true }).props.children.length > 80);
}
assert.equal(send().disabled, true);
for (const button of root.root.findAllByType('Switch')) {
  await renderer.act(async () => send().onPress());
  assert.equal(calls.length, 0);
  await renderer.act(async () => button.props.onValueChange(true));
}
await renderer.act(async () => send().onPress());
assert.equal(done, true);
assert.deepEqual(calls, [
  ['owner', { kind: 'acceptPolicy', adult: true, agree: true, version: policy.version, hash }],
]);
await renderer.act(async () => root.unmount());
console.log(
  'PASS inventory sources, version and digest, React four documents and two explicit choices',
);
const { getDeveloperDiagnostic } = load('src/utils/errorLogging.ts');
const diag = getDeveloperDiagnostic(
  new Error('a@example.test +81 90 1234 5678 https://example.test/path Bearer abc123'),
  undefined,
  { uid: 'sensitive', nested: { details: 'sensitive', message: 'sensitive' } },
);
assert.doesNotMatch(JSON.stringify(diag), /example|5678|abc123|sensitive/);
const { aggregate } = load('functions/src/aggregate.ts');
assert.equal(aggregate([{ uid: 'x', kind: 'match', text: 'sensitive' }]), null);
const rows = Array.from({ length: 20 }, (_, i) => ({
  uid: 'private' + i,
  kind: 'match',
  text: 'sensitive',
}));
assert.equal(aggregate(Array(20).fill(rows[0])), null);
assert.deepEqual(aggregate(rows), { participants: 20 });
console.log(
  'PASS synthetic masking, single cohort suppressed, repeated individual suppressed, aggregate allowlist',
);

// Reuse the screen's existing refresh timer and model the server's language projection.
const requests = [];
const user = { uid: 'viewer' };
const session = { currentUser: user, sessionGeneration: 1 };
Object.assign(modules, {
  'react-native': {
    StyleSheet: { create: (s) => s },
    Text: 'Text',
    ScrollView: 'ScrollView',
    View: 'View',
  },
  '../context/AuthContext': { useAuth: () => session },
  '../context/ProfileContext': { useCurrentProfile: () => ({ profile: user }) },
  '../repositories/profileRepository': {
    discoverPage: (cursor, target) => {
      assert.equal(cursor, null);
      assert.equal(target, 'peer');
      const task = Promise.withResolvers();
      requests.push(task);
      return task.promise;
    },
  },
  '../firebase/config': { hasFirebaseConfig: () => true },
  './SafetyScreen': { SafetyScreen: 'Safety' },
  '../utils/logging': { logDevError: () => {} },
  '../theme/theme': { colors: {}, radius: {}, spacing: {}, typography: {} },
  '../constants/options': {
    languageLabel: (x) => x,
    levelLabel: (x) => x,
    learningGoalLabel: (x) => x,
  },
  '../components/AppButton': { AppButton: 'Button' },
  '../components/MatchReasonList': { MatchReasonList: 'Reasons' },
  '../components/ProfileAvatar': { ProfileAvatar: 'Avatar' },
});
modules['../utils/profileLanguages'] = load('src/utils/profileLanguages.ts');
modules['../services/matchingService'] = load('src/services/matchingService.ts');
const { UserDetailScreen } = load('src/screens/UserDetailScreen.tsx');
const saved = {
  uid: 'peer',
  displayName: 'initial',
  nativeLang: 'ja',
  targetLang: 'en',
  nativeLangs: ['ja', 'fr'],
  targetLangs: ['en', 'de', 'es'],
  interests: [],
  availableTimes: [],
};
const snapshot = structuredClone(saved);
const props = { route: { params: { profile: saved, scoreResult: { score: 999 } } } };
const render = () => React.createElement(UserDetailScreen, props);
const originalTimer = globalThis.setInterval;
let refresh;
globalThis.setInterval = (fn, ms) => {
  assert.equal(ms, 30000);
  refresh = fn;
  return 0;
};
const text = () =>
  root.root
    .findAllByType('Text')
    .map((n) => n.children.join(''))
    .join('|');
const respond = async (profiles) =>
  renderer.act(async () => requests.shift().resolve({ profiles }));
const tick = async () => renderer.act(async () => refresh());
try {
  await renderer.act(async () => {
    root = renderer.create(render());
  });
  assert.equal(requests.length, 1);
  const premium = { ...saved, displayName: 'latest' };
  await respond([premium]);
  assert.match(text(), /latest/);
  assert.doesNotMatch(text(), /initial|999/);
  assert.match(text(), /en, de, es/);
  await tick();
  await respond([{ ...premium, nativeLangs: ['ja'], targetLangs: ['en'] }]);
  assert.match(text(), /Learning: en/);
  assert.doesNotMatch(text(), /ja, fr|en, de/);
  await tick();
  await renderer.act(async () => requests.shift().reject(new Error('offline')));
  assert.match(text(), /Profile unavailable/);
  assert.doesNotMatch(text(), /latest|initial/);
  assert.equal(root.root.findAllByType('Safety').length, 1);
  await tick();
  await respond([premium]);
  assert.match(text(), /ja, fr/);
  assert.match(text(), /en, de, es/);
  await tick();
  session.sessionGeneration++;
  await renderer.act(async () => root.update(render()));
  await respond([premium]);
  assert.match(text(), /Loading profile/);
  await respond([{ ...premium, uid: 'different' }]);
  assert.match(text(), /Profile unavailable/);
  assert.deepEqual(saved, snapshot);
  assert.equal(requests.length, 0);
  console.log(
    'PASS detail premium 2/3 -> free 1/1 -> offline -> restored 2/3; stale session, wrong target, input unchanged',
  );
} finally {
  globalThis.setInterval = originalTimer;
  await renderer.act(async () => root.unmount());
}
