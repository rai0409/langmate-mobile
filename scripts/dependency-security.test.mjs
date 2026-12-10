import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, dependencyCounts, evaluate, registry } from './dependency-security.mjs';

function fixture(severity) {
  const name = 'fixture',
    path = 'node_modules/fixture',
    id = 'GHSA-aaaa-bbbb-cccc';
  const lock = JSON.stringify({
    packages: { '': {}, [path]: { version: '1.0.0' }, 'node_modules/parent': { version: '1.0.0' } },
  });
  const locks = { app: lock, functions: lock },
    reports = {};
  for (const scope of Object.keys(locks)) {
    reports[scope] = {};
    for (const mode of ['all', 'runtime']) {
      const hit = scope === 'app' && mode === 'all' && severity;
      const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: hit ? 1 : 0 };
      const vulnerabilities = {};
      if (hit) {
        counts[severity]++;
        vulnerabilities[name] = {
          name,
          severity,
          nodes: [path],
          via: [{ severity, url: 'https://github.com/advisories/' + id }],
        };
      }
      reports[scope][mode] = {
        status: hit ? 1 : 0,
        stdout: JSON.stringify({
          auditReportVersion: 2,
          metadata: {
            vulnerabilities: counts,
            dependencies: { prod: 3, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 2 },
          },
          vulnerabilities,
        }),
      };
    }
  }
  const exception = {
    scope: 'app',
    mode: 'all',
    name,
    path,
    id,
    version: '1.0.0',
    severity,
    packageSeverity: severity,
    lockHash: createHash('sha256').update(lock).digest('hex'),
    status: 'approved',
    approvedOn: '2026-01-01',
    expires: '2026-02-01',
    owner: 'fixture owner',
    reachability: 'BUILD_REACHABLE',
    reason: 'fixture',
    mitigation: 'fixture',
    plan: 'fixture',
    removal: 'fixture',
  };
  return {
    reports,
    exception,
    check: (exceptions = []) => evaluate(reports, locks, exceptions, '2026-01-02'),
  };
}
for (const severity of [undefined, 'moderate', 'low'])
  test('records ' + severity, () => fixture(severity).check());
for (const severity of ['high', 'critical'])
  test('blocks new ' + severity, () => assert.throws(() => fixture(severity).check()));
test('approved exact exception', () => {
  const f = fixture('high');
  f.check([f.exception]);
});
for (const [field, value] of Object.entries({
  status: 'pending',
  expires: '2026-01-02',
  version: '1.0.1',
  path: 'node_modules/other',
  severity: 'critical',
  lockHash: 'changed',
}))
  test('rejects exception ' + field, () => {
    const f = fixture('high');
    assert.throws(() => f.check([{ ...f.exception, [field]: value }]));
  });
for (const [label, result] of Object.entries({
  malformed: { status: 0, stdout: '{' },
  network: { status: 1, stdout: '{"error":"network"}' },
  missing: undefined,
}))
  test('rejects Functions ' + label, () => {
    const f = fixture();
    f.reports.functions.runtime = result;
    assert.throws(() => f.check());
  });

test('propagated parent requires its own approval', () => {
  const f = fixture('high');
  const result = f.reports.app.all;
  const data = JSON.parse(result.stdout);
  data.vulnerabilities.parent = {
    name: 'parent',
    severity: 'high',
    nodes: ['node_modules/parent'],
    via: ['fixture'],
  };
  data.metadata.vulnerabilities.high++;
  data.metadata.vulnerabilities.total++;
  result.stdout = JSON.stringify(data);
  assert.throws(() => f.check([f.exception]));
  f.check([f.exception, { ...f.exception, name: 'parent', path: 'node_modules/parent' }]);
});

for (const scope of ['app', 'functions']) {
  for (const wrong of [1, -1, 1.5, '2', null]) {
    test(`rejects ${scope} dependency total ${JSON.stringify(wrong)}`, () => {
      const f = fixture();
      const report = f.reports[scope].all;
      const data = JSON.parse(report.stdout);
      data.metadata.dependencies.total = wrong;
      report.stdout = JSON.stringify(data);
      assert.throws(() => f.check(), /inventory/);
    });
  }
}
test('requires optional classification even when zero', () => {
  const f = fixture();
  const report = f.reports.functions.runtime;
  const data = JSON.parse(report.stdout);
  delete data.metadata.dependencies.optional;
  report.stdout = JSON.stringify(data);
  assert.throws(() => f.check(), /inventory/);
});

test('counts root, devOptional and overlapping flags in a nested inventory', () => {
  const packages = {
    '': {},
    'node_modules/a': { version: '1', devOptional: true },
    'node_modules/a/node_modules/@example/b': { version: '2', dev: true, peer: true },
    'node_modules/c': { version: '1', optional: true, os: ['darwin'] },
  };
  assert.deepEqual(dependencyCounts(packages), {
    prod: 2,
    dev: 1,
    optional: 1,
    peer: 1,
    peerOptional: 0,
    total: 3,
  });
  for (const bad of [
    'node_modules/a/../bad',
    'node_modules/a/extra',
    'node_modules/missing/node_modules/b',
  ])
    assert.throws(() => dependencyCounts({ ...packages, [bad]: { version: '1' } }));
  assert.throws(() =>
    dependencyCounts({ ...packages, 'node_modules/a': { version: '1', optional: 0 } }),
  );
});

function withCollector(t, change = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'audit-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'functions'));
  for (const [scope, count] of [
    ['.', 12],
    ['functions', 4],
  ]) {
    const pkg = { name: scope === '.' ? 'app' : 'functions', version: '1' };
    const packages = { '': pkg };
    for (let i = 0; i < count; i++) packages['node_modules/p' + i] = { version: '1' };
    writeFileSync(join(root, scope, 'package.json'), JSON.stringify(pkg));
    writeFileSync(
      join(root, scope, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages }),
    );
  }
  let home;
  t.after(() => {
    if (home) assert(!existsSync(home));
  });
  const calls = [];
  const run = (_cmd, args, options) => {
    const { cwd, env } = options;
    home = env.HOME;
    assert.equal(env.NODE_ENV, 'development');
    assert.deepEqual(Object.keys(env).sort(), [
      'HOME',
      'NODE_ENV',
      'PATH',
      'npm_config_globalconfig',
      'npm_config_userconfig',
    ]);
    assert(
      env.npm_config_globalconfig.startsWith(home + '/') &&
        env.npm_config_userconfig.startsWith(home + '/'),
    );
    const all = args.includes('--include=dev');
    const include = ['prod', 'optional', 'peer', ...(all ? ['dev'] : [])];
    if (args[0] !== '--version') {
      for (const i of include) assert(args.includes('--include=' + i));
      assert.equal(args.includes('--omit=dev'), !all);
      for (const flag of [
        '--package-lock=true',
        '--package-lock-only=true',
        '--audit-level=info',
        '--registry=' + registry,
      ])
        assert(args.includes(flag));
    }
    const inventory = dependencyCounts(
      JSON.parse(readFileSync(join(cwd, 'package-lock.json'))).packages,
    );
    const config = {
      registry,
      include,
      omit: all ? [] : ['dev'],
      'package-lock': true,
      'package-lock-only': true,
      'audit-level': 'info',
    };
    const data = {
      auditReportVersion: 2,
      vulnerabilities: {},
      metadata: {
        dependencies: inventory,
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
      },
    };
    const result = {
      status: 0,
      stdout:
        args[0] === '--version' ? '10.8.2' : JSON.stringify(args[0] === 'config' ? config : data),
    };
    if (args[0] === 'audit') calls.push([inventory.total, all]);
    change({ root, cwd, args, result, config, data });
    return result;
  };
  return {
    root,
    calls,
    check() {
      const { reports, locks } = collect(root, run);
      evaluate(reports, locks, []);
    },
  };
}
test('four pinned audit scopes survive external npm and production settings', (t) => {
  const vars = {
    NODE_ENV: 'production',
    npm_config_omit: 'dev',
    NPM_CONFIG_INCLUDE: 'dev',
    NPM_CONFIG_REGISTRY: 'https://example.invalid',
    npm_config_package_lock: 'false',
  };
  for (const [k, v] of Object.entries(vars)) setExternal(k, v);
  function setExternal(k, v) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => {
      if (old === undefined) delete process.env[k];
      else process.env[k] = old;
    });
  }
  const f = withCollector(t);
  f.check();
  assert.deepEqual(f.calls, [
    [12, true],
    [12, false],
    [4, true],
    [4, false],
  ]);
});
for (const [key, value] of Object.entries({
  registry: 'https://example.invalid',
  include: [],
  omit: ['optional'],
  'package-lock': false,
  'package-lock-only': false,
  'audit-level': 'high',
}))
  test('rejects effective config ' + key, (t) => {
    const f = withCollector(t, ({ args, result, config }) => {
      if (args[0] === 'config') result.stdout = JSON.stringify({ ...config, [key]: value });
    });
    assert.throws(f.check);
  });
for (const [label, command, patch] of [
  ['npm version', '--version', { stdout: '11.0.0' }],
  ['config failure', 'config', { status: 1 }],
  ['signal', 'audit', { signal: 'SIGTERM' }],
  ['timeout', 'audit', { error: new Error('timeout') }],
  ['exit', 'audit', { status: 2 }],
])
  test('rejects ' + label, (t) => {
    const f = withCollector(t, ({ args, result }) => {
      if (args[0] === command) Object.assign(result, patch);
    });
    assert.throws(f.check);
  });
for (const file of ['package-lock.json', 'package.json'])
  test('rejects changed ' + file, (t) => {
    const f = withCollector(t, ({ root, args }) => {
      if (args[0] === 'audit') writeFileSync(join(root, file), '\n', { flag: 'a' });
    });
    assert.throws(f.check, /changed/);
  });
for (const file of ['.npmrc', 'npm-shrinkwrap.json'])
  test('rejects project ' + file, (t) => {
    const f = withCollector(t);
    writeFileSync(join(f.root, 'functions', file), '{}');
    assert.throws(f.check, /unsupported audit configuration/);
  });
test('requires matching manifest declarations', (t) => {
  const f = withCollector(t);
  writeFileSync(join(f.root, 'package.json'), '{"name":"other"}');
  assert.throws(f.check, /declaration/);
});
test('rejects audit inventory from the other scope', (t) => {
  const f = withCollector(t, ({ args, data, result }) => {
    if (args[0] === 'audit') {
      data.metadata.dependencies.total = 4;
      result.stdout = JSON.stringify(data);
    }
  });
  assert.throws(f.check, /inventory/);
});

// Archived npm output paired with the version and flags of each historical lock entry.
test('validates eight archived inventories and rejects their unapproved findings', () => {
  const stages = JSON.parse(
    gunzipSync(readFileSync(new URL('./fixtures/pr04-audit-history.json.gz', import.meta.url))),
  );
  for (const scopes of Object.values(stages)) {
    const reports = {},
      locks = {};
    for (const [scope, { packages, all, runtime }] of Object.entries(scopes)) {
      locks[scope] = JSON.stringify({ packages });
      reports[scope] = {};
      for (const [mode, data] of Object.entries({ all, runtime })) {
        assert.deepEqual(data.metadata.dependencies, dependencyCounts(packages));
        reports[scope][mode] = { status: 1, stdout: JSON.stringify(data) };
      }
    }
    assert.throws(() => evaluate(reports, locks, []), /GHSA-/);
  }
});
