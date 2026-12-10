import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const scopes = ['app', 'functions'];
const modes = ['all', 'runtime'];
const levels = ['info', 'low', 'moderate', 'high', 'critical'];
const severe = (level) => ['high', 'critical'].includes(level);
const read = (path) => readFileSync(path, 'utf8');
const digest = (value) => createHash('sha256').update(value).digest('hex');

function advisorySources(entries, name, ancestors = new Set()) {
  if (ancestors.has(name)) return [];
  const entry = entries[name];
  assert(entry && Array.isArray(entry.via) && entry.via.length, 'invalid advisory dependency');
  const visited = new Set(ancestors).add(name);
  return entry.via.flatMap((source) =>
    typeof source === 'string' ? advisorySources(entries, source, visited) : [source],
  );
}

export function evaluate(
  reports,
  locks,
  exceptions,
  today = new Date().toISOString().slice(0, 10),
) {
  const findings = new Map();
  for (const scope of scopes) {
    const packages = JSON.parse(locks[scope]).packages;
    for (const mode of modes) {
      const { status, stdout, error } = reports[scope][mode];
      const data = JSON.parse(stdout);
      assert(!error && !data.error && data.auditReportVersion === 2, 'invalid audit');
      assert(!reports[scope][mode].signal, 'audit terminated by signal');
      assert.deepEqual(
        data.metadata.dependencies,
        dependencyCounts(packages),
        'audit inventory mismatch',
      );
      const counts = data.metadata.vulnerabilities;
      const entries = Object.entries(data.vulnerabilities);
      assert(!Array.isArray(data.vulnerabilities) && typeof data.vulnerabilities === 'object');
      assert.equal(counts.total, entries.length);
      assert.equal(status, entries.length ? 1 : 0);
      for (const level of levels) {
        assert.equal(counts[level], entries.filter(([, v]) => v.severity === level).length);
      }
      for (const [name, v] of entries) {
        assert(
          v.name === name &&
            levels.includes(v.severity) &&
            Array.isArray(v.nodes) &&
            v.nodes.length &&
            Array.isArray(v.via) &&
            v.via.length,
        );
        for (const path of v.nodes) {
          const version = packages[path]?.version;
          assert(version && path.endsWith('node_modules/' + name));
          const sources = advisorySources(data.vulnerabilities, name);
          assert(sources.length, 'unresolved advisory dependency');
          for (const advisory of sources) {
            const source = new URL(advisory.url);
            assert.equal(source.origin, 'https://github.com');
            assert(source.pathname.startsWith('/advisories/'));
            const id = source.pathname.split('/').pop();
            assert(
              /^GHSA-[a-z0-9]{4}(-[a-z0-9]{4}){2}$/.test(id) && levels.includes(advisory.severity),
            );
            const finding = {
              scope,
              mode,
              name,
              path,
              version,
              id,
              severity: advisory.severity,
              packageSeverity: v.severity,
              lockHash: digest(locks[scope]),
            };
            findings.set(JSON.stringify(finding), finding);
          }
        }
      }
      console.log(scope, mode, JSON.stringify(counts));
    }
  }
  const required = [...findings.values()].filter(
    (item) => severe(item.severity) || severe(item.packageSeverity),
  );
  assert(Array.isArray(exceptions));
  for (const e of exceptions) {
    assert(e.status === 'approved' && e.approvedOn <= today && today < e.expires);
    for (const date of [e.approvedOn, e.expires])
      assert.equal(new Date(date).toISOString().slice(0, 10), date);
    for (const field of ['owner', 'reachability', 'reason', 'mitigation', 'plan', 'removal'])
      assert(typeof e[field] === 'string' && e[field].trim());
    const i = required.findIndex((f) => Object.keys(f).every((k) => f[k] === e[k]));
    assert(i >= 0, 'stale or mismatched exception');
    required.splice(i, 1);
  }
  assert(!required.length, JSON.stringify(required));
}

// npm 10.8.2 Arborist AuditReport.toJSON includes the root in the
// classifications, excludes it from total, and counts overlapping flags.
export function dependencyCounts(packages) {
  const counts = { prod: 0, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 0 };
  assert(packages && typeof packages === 'object' && !Array.isArray(packages));
  assert(Object.hasOwn(packages, ''), 'missing lock root');
  for (const [path, pkg] of Object.entries(packages)) {
    assert(pkg && typeof pkg === 'object' && !Array.isArray(pkg));
    for (const flag of ['dev', 'optional', 'peer', 'devOptional', 'peerOptional'])
      if (Object.hasOwn(pkg, flag)) assert.equal(typeof pkg[flag], 'boolean');
    if (path) {
      const parts = path.split('/node_modules/');
      assert(parts[0].startsWith('node_modules/'), 'unsupported lock layout');
      parts[0] = parts[0].slice('node_modules/'.length);
      assert(
        parts.every((name) =>
          /^(?:@[a-z0-9_~-][a-z0-9._~-]*\/)?[a-z0-9_~-][a-z0-9._~-]*$/i.test(name),
        ),
        'unsupported lock layout',
      );
      const parent = path.slice(0, path.lastIndexOf('/node_modules/'));
      if (parts.length > 1) assert(Object.hasOwn(packages, parent), 'missing lock parent');
      assert(
        typeof pkg.version === 'string' && pkg.version.trim() && !pkg.link,
        'unsupported lock entry',
      );
      counts.total++;
    }
    let prod = true;
    for (const flag of ['dev', 'optional', 'peer', 'peerOptional']) {
      if (pkg[flag]) {
        assert.equal(pkg[flag], true);
        counts[flag]++;
        prod = false;
      }
    }
    if (prod) counts.prod++;
  }
  assert(counts.total > 0, 'empty lockfile');
  return counts;
}

export const registry = 'https://registry.npmjs.org/';
export function auditArgs(mode) {
  assert(modes.includes(mode));
  return [
    'audit',
    '--json',
    '--package-lock=true',
    '--package-lock-only=true',
    '--registry=' + registry,
    '--audit-level=info',
    '--include=prod',
    '--include=optional',
    '--include=peer',
    mode === 'all' ? '--include=dev' : '--omit=dev',
  ];
}

export function collect(root, run = spawnSync, record = () => {}) {
  const reports = {},
    locks = {},
    manifests = {};
  const home = mkdtempSync(join(tmpdir(), 'pairchi-audit-'));
  try {
    const options = {
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 32 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        NODE_ENV: 'development',
        npm_config_userconfig: join(home, 'user.npmrc'),
        npm_config_globalconfig: join(home, 'global.npmrc'),
      },
    };
    function checkFiles(scope) {
      const cwd = resolve(root, scope === 'app' ? '.' : 'functions');
      for (const file of ['.npmrc', 'npm-shrinkwrap.json'])
        assert(
          !lstatSync(join(cwd, file), { throwIfNoEntry: false }),
          'unsupported audit configuration: ' + file,
        );
      const lock = read(join(cwd, 'package-lock.json'));
      const manifest = read(join(cwd, 'package.json'));
      const pkg = JSON.parse(manifest),
        tree = JSON.parse(lock);
      assert.equal(tree.lockfileVersion, 3);
      for (const key of [
        'name',
        'version',
        'engines',
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
        'peerDependenciesMeta',
        'workspaces',
      ])
        assert.deepEqual(pkg[key], tree.packages[''][key], 'lock declaration mismatch: ' + key);
      if (Object.hasOwn(locks, scope)) {
        assert.equal(digest(lock), digest(locks[scope]), 'lockfile changed');
        assert.equal(digest(manifest), digest(manifests[scope]), 'manifest changed');
      }
      locks[scope] = lock;
      manifests[scope] = manifest;
      return cwd;
    }
    for (const scope of scopes) checkFiles(scope);
    for (const scope of scopes) {
      checkFiles(scope);
      const cwd = join(home, scope);
      mkdirSync(cwd);
      writeFileSync(join(cwd, 'package.json'), manifests[scope]);
      writeFileSync(join(cwd, 'package-lock.json'), locks[scope]);
      const version = run('npm', ['--version'], { ...options, cwd });
      assert(
        !version.error &&
          !version.signal &&
          version.status === 0 &&
          version.stdout.trim() === '10.8.2',
        'requires npm 10.8.2',
      );
      reports[scope] = {};
      for (const mode of modes) {
        const args = auditArgs(mode);
        function verifyConfig() {
          const config = run('npm', ['config', 'list', '--json', ...args.slice(2)], {
            ...options,
            cwd,
          });
          assert(
            !config.error && !config.signal && config.status === 0,
            'npm configuration unavailable',
          );
          const c = JSON.parse(config.stdout);
          assert.equal(c.registry, registry, 'registry mismatch');
          assert.deepEqual(
            c.include.slice().sort(),
            mode === 'all' ? ['dev', 'optional', 'peer', 'prod'] : ['optional', 'peer', 'prod'],
          );
          assert.deepEqual(c.omit, mode === 'all' ? [] : ['dev']);
          assert(
            c['package-lock'] === true &&
              c['package-lock-only'] === true &&
              c['audit-level'] === 'info',
          );
        }
        verifyConfig();
        checkFiles(scope);
        const start = new Date().toISOString();
        const result = run('npm', args, { ...options, cwd });
        reports[scope][mode] = result;
        record({ scope, mode, cwd, args, start, end: new Date().toISOString(), result });
        assert(
          !result.error && !result.signal && [0, 1].includes(result.status),
          'audit process failed',
        );
        verifyConfig();
        assert.equal(read(join(cwd, 'package-lock.json')), locks[scope], 'audit lockfile changed');
        assert.equal(read(join(cwd, 'package.json')), manifests[scope], 'audit manifest changed');
        checkFiles(scope);
      }
    }
    for (const scope of scopes) checkFiles(scope);
    return { locks, reports };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { reports, locks } = collect('.');
  evaluate(reports, locks, JSON.parse(read('security/dependency-exceptions.json')));
}
