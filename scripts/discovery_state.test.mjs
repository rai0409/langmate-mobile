import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import renderer from 'react-test-renderer';
import ts from 'typescript';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act, create } = renderer;
let user = { uid: 'first' };
let profile = user;
const requests = [];
const mocks = {
  firestoreOrder: { compareFirestoreIds: (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) },
  react: React,
  'react-native': {
    FlatList: 'FlatList',
    RefreshControl: 'RefreshControl',
    Text: 'Text',
    View: 'View',
    StyleSheet: { create: (x) => x },
  },
  '@react-navigation/native': { useNavigation: () => ({}), useIsFocused: () => true },
  AuthContext: { useAuth: () => ({ currentUser: user }) },
  ProfileContext: { useCurrentProfile: () => ({ profile }) },
  profileRepository: {
    discoverPage: (cursor) =>
      new Promise((resolve, reject) => requests.push({ cursor, resolve, reject })),
  },
  matchingService: { filterAndRankCandidates: (_, items) => items.map((profile) => ({ profile })) },
  theme: { colors: {}, spacing: {}, typography: {}, radius: {} },
  logging: { logDevError: () => {} },
};
const source = readFileSync('src/screens/DiscoverScreen.tsx', 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
});
const out = {};
new Function('require', 'exports', outputText)(
  (id) => mocks[id] ?? mocks[id.split('/').pop()] ?? { [id.split('/').pop()]: id.split('/').pop() },
  out,
);
const view = () => React.createElement(out.DiscoverScreen);
let root;
await act(async () => {
  root = create(view());
});
const old = requests[0];
user = { uid: 'second' };
profile = user;
await act(async () => root.update(view()));
assert.equal(requests[1].cursor, null);
await act(async () => old.resolve({ profiles: [{ uid: 'old' }], cursor: null }));
assert.equal(root.root.findAllByType('FlatList').length, 0);
await act(async () =>
  requests[1].resolve({ profiles: [], cursor: { owner: user.uid, id: 'p0049' } }),
);
const empty = () => root.root.findByType('EmptyState');
assert.equal(empty().props.actionTitle, 'Load more');
await act(async () => {
  empty().props.onAction();
  empty().props.onAction();
});
assert.equal(requests.length, 3);
await act(async () => requests[2].reject(new Error('Network')));
assert.equal(empty().props.title, 'Partners unavailable');
await act(async () => empty().props.onAction());
await act(async () => requests[3].resolve({ profiles: [], cursor: null }));
assert.equal(empty().props.title, 'No more partners right now');
console.log(
  'PASS account switch, stale response, exhausted filtered page, concurrent load guard, error retry, empty result without mocks',
);

let refresh;
const realInterval = globalThis.setInterval;
globalThis.setInterval = (fn) => {
  refresh = fn;
  return 1;
};
try {
  await act(async () => root.unmount());
  await act(async () => {
    root = create(view());
  });
  await act(async () =>
    requests
      .at(-1)
      .resolve({ profiles: [{ uid: 'candidate' }], cursor: { owner: user.uid, id: 'cursor' } }),
  );
  const list = () => root.root.findByType('FlatList');
  assert.equal(list().props.data[0].profile.uid, 'candidate');
  await act(async () => {
    void list().props.ListFooterComponent.props.onPress();
  });
  const stale = requests.at(-1);
  await act(async () => {
    refresh();
  });
  await act(async () => requests.at(-1).resolve({ profiles: [], cursor: null }));
  await act(async () => stale.resolve({ profiles: [{ uid: 'candidate' }], cursor: null }));
  assert.equal(root.root.findAllByType('FlatList').length, 0);
  await act(async () => {
    refresh();
  });
  await act(async () => requests.at(-1).reject(new Error('offline')));
  assert.equal(empty().props.title, 'Partners unavailable');
  console.log(
    'PASS R1 expired discovery response rejected after new safety snapshot, failure hides candidates',
  );
} finally {
  globalThis.setInterval = realInterval;
}
let emitMatches,
  resolveHistory,
  closed = false;
mocks['@react-navigation/native'].useIsFocused = () => true;
mocks.config = { hasFirebaseConfig: () => true };
mocks.profileRepository.getProfile = async () => ({ displayName: 'Synthetic' });
mocks.safetyRepository = {
  listenBlocksForUser: (_uid, next) => {
    next([]);
    return () => {};
  },
  toBlockSets: () => ({ blockedByMe: new Set(), blockedMe: new Set() }),
  isUidBlocked: () => false,
};
mocks.matchRepository = {
  listenMatchesForUser: (_uid, next) => {
    emitMatches = next;
    return () => {
      closed = true;
    };
  },
  matchHistoryPage: () =>
    new Promise((resolve) => {
      resolveHistory = resolve;
    }),
  matchActivity: (m) => m.updatedAt,
};
mocks['firebase/firestore'] = {
  Timestamp: class Timestamp {
    toDate() {
      return new Date(2026, 0, 2, 9, 30);
    }
  },
};
mocks['react-native'].Pressable = 'Pressable';
let confirmMember, failMember;
mocks.memberStateRepository = {
  listenMemberState: (_, __, next, error) => {
    confirmMember = next;
    failMember = error;
    return () => {};
  },
};
const screen = ts.transpileModule(readFileSync('src/screens/MatchesScreen.tsx', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
}).outputText;
const matches = {};
new Function('require', 'exports', screen)(
  (id) => mocks[id] ?? mocks[id.split('/').pop()] ?? { [id.split('/').pop()]: id.split('/').pop() },
  matches,
);
await act(async () => root.update(React.createElement(matches.MatchesScreen)));
const row = (matchId, updatedAt) => ({ matchId, updatedAt, memberUids: [user.uid, matchId] });
await act(async () => emitMatches([row('b', '2'), row('a', '1')]));
await act(async () => resolveHistory({ matches: [row('a', '0'), row('b', '2')], cursor: null }));
const order = () => root.root.findByType('FlatList').props.data.map((r) => r.match.matchId);
assert.deepEqual(order(), ['b', 'a']);
const currentList = () => root.root.findByType('FlatList').props;
const item = {
  ...currentList().data[0],
  match: {
    ...currentList().data[0].match,
    updatedAt: new mocks['firebase/firestore'].Timestamp(),
    lastMessage: 'こんにちは 🌏',
  },
};
const renderRow = () => JSON.stringify(currentList().renderItem({ item }));
await act(async () => currentList().onViewableItemsChanged({ viewableItems: [{ item }] }));
assert.match(renderRow(), /Checking match availability/);
await act(async () => confirmMember({ unreadCount: 102 }));
assert.match(renderRow(), /99\+/);
assert.match(renderRow(), /2026/);
assert.match(renderRow(), /こんにちは 🌏/);
await act(async () => failMember(new Error('offline')));
assert.doesNotMatch(renderRow(), /こんにちは/);
assert.match(renderRow(), /Verify match again/);
await act(async () => currentList().renderItem({ item }).props.children.props.onPress());
assert.match(renderRow(), /Checking match availability/);
await act(async () => confirmMember({ unreadCount: 0 }));
assert.match(renderRow(), /Chat with Synthetic/);
console.log('PASS verified row, local date, badge, unconfirmed state and manual recovery');
await act(async () => emitMatches([row('a', '3'), row('b', '2')]));
assert.deepEqual(order(), ['a', 'b']);
await act(async () => root.unmount());
assert.ok(closed);
console.log(
  'PASS match list order, stale historical overlap, live reordering, deduplication and cleanup',
);

const reconnectRows = (start, count) =>
  Array.from({ length: count }, (_, i) =>
    row('r' + (start + i), String(start + i).padStart(4, '0')),
  );
await act(async () => {
  root = create(React.createElement(matches.MatchesScreen));
});
await act(async () => emitMatches(reconnectRows(0, 50)));
const obsolete = resolveHistory;
await act(async () => emitMatches(reconnectRows(100, 50)));
await act(async () => obsolete({ matches: [row('obsolete', '9999')], cursor: null }));
assert.equal(
  root.root
    .findAllByType('FlatList')
    .flatMap((v) => v.props.data)
    .some((r) => r.match.matchId === 'obsolete'),
  false,
);
await act(async () =>
  resolveHistory({ matches: reconnectRows(100, 50), cursor: { owner: user.uid } }),
);
const nextPage = async (start, more) => {
  const footer = root.root.findByType('FlatList').props.ListFooterComponent;
  await act(async () => {
    footer.props.onPress();
  });
  await act(async () =>
    resolveHistory({
      matches: reconnectRows(start, 50),
      cursor: more ? { owner: user.uid } : null,
    }),
  );
};
await nextPage(50, true);
await nextPage(0, false);
assert.equal(new Set(order()).size, 150);
await act(async () => emitMatches(reconnectRows(75, 50)));
const oldPage = resolveHistory;
await act(async () => emitMatches([row('r0', '9999'), ...reconnectRows(76, 49)]));
await act(async () =>
  oldPage({ matches: [{ ...row('r0', '9999'), lastMessage: 'stale' }], cursor: null }),
);
await act(async () =>
  resolveHistory({ matches: [{ ...row('r0', '9999'), lastMessage: 'also stale' }], cursor: null }),
);
assert.equal(order()[0], 'r0');
assert.equal(root.root.findByType('FlatList').props.data[0].match.lastMessage, undefined);
console.log('PASS R1 partial overlap, historical match at head, equal-time stale contents');
await act(async () => root.unmount());
console.log('PASS R1 complete window replacement, obsolete response and 150 reachable matches');
