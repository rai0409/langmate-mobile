import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const { emulators } = JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url)));
const states = {
  push: [
    'pending',
    'processing',
    'sent',
    'skipped',
    'retryable_failed',
    'delivery_unknown',
    'permanently_failed',
  ],
  deletion: [
    'scheduled',
    'processing',
    'retryable_failed',
    'permanently_failed',
    'completed',
    'cancelled',
    'requested',
  ],
  reports: ['submitted', 'under_review', 'proposed', 'dismissed', 'resolved'],
};

export function summarize(sample) {
  return Object.fromEntries(
    Object.entries(states).map(([name, allowed]) => {
      const rows = sample?.[name];
      const counts = Object.fromEntries(allowed.map((key) => [key, 0]));
      if (!Array.isArray(rows)) return [name, null];
      for (const row of rows) {
        const key = name === 'reports' ? row?.state : row?.status;
        if (!allowed.includes(key)) return [name, null];
        counts[key]++;
      }
      return [name, { total: rows.length, ...counts }];
    }),
  );
}

async function request(port, path) {
  return fetch('http://127.0.0.1:' + port + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(2500),
  });
}

export async function health(get = request) {
  let registry;
  async function check(name, port, path = '/') {
    try {
      const res = await get(port, name === 'storage' ? '/v0/' : path);
      if (name === 'web')
        return res.ok && (await res.text()).trim() === 'packager-status:running'
          ? '正常'
          : '取得不能';
      if (name === 'hub') {
        const data = await res.json();
        if (!res.ok || data?.hub?.port !== port) return '取得不能';
        registry = data;
        return '正常';
      }
      if (name === 'storage' && (!res.ok || (await res.json()).emulator !== 'storage'))
        return '取得不能';
      const entry = registry?.[name];
      const reachable = res.ok || (name === 'functions' && res.status === 404);
      return reachable && entry?.port === port && entry.host === '127.0.0.1' ? '正常' : '取得不能';
    } catch (error) {
      return error.cause?.code === 'ECONNREFUSED' ? '停止' : '取得不能';
    }
  }
  const hub = await check('hub', 4400, '/emulators');
  const names = ['auth', 'firestore', 'storage', 'functions', 'web'];
  const values = await Promise.all(
    names.map((name) =>
      name === 'web' ? check(name, 8081, '/status') : check(name, emulators[name].port),
    ),
  );
  return { hub, ...Object.fromEntries(names.map((key, i) => [key, values[i]])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (mode === 'health') console.log(JSON.stringify(await health(), null, 2));
  else if (mode === 'sample') {
    const sample = Object.fromEntries(
      Object.entries(states).map(([name, keys]) => [
        name,
        keys.map((key) => (name === 'reports' ? { state: key } : { status: key })),
      ]),
    );
    sample.push.push({ status: 'sent' }, { status: 'pending' });
    console.log(JSON.stringify({ synthetic: summarize(sample) }, null, 2));
  } else throw new Error('Expected health or sample');
}
