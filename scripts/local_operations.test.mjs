import assert from 'node:assert/strict';
import test from 'node:test';
import { health, summarize } from './local_operations.mjs';

test('counts outbox rows once and preserves the input', () => {
  const sample = {
    push: [
      'pending',
      'pending',
      'delivery_unknown',
      'retryable_failed',
      'permanently_failed',
      'sent',
      'processing',
    ].map((status) => ({ status })),
    deletion: [{ status: 'scheduled' }, { status: 'completed' }],
    reports: [{ state: 'proposed' }, { state: 'proposed' }],
  };
  const before = structuredClone(sample);
  const result = summarize(sample);
  assert.deepEqual(result.push, {
    total: 7,
    pending: 2,
    processing: 1,
    sent: 1,
    skipped: 0,
    retryable_failed: 1,
    delivery_unknown: 1,
    permanently_failed: 1,
  });
  assert.equal(result.deletion.completed, 1);
  assert.equal(result.deletion.scheduled, 1);
  assert.equal(result.reports.proposed, 2);
  assert.deepEqual(sample, before);
});
test('unknown, invalid and absent differ from empty', () => {
  assert.deepEqual(summarize({ reports: [{}], push: [{ status: 'other' }] }), {
    push: null,
    reports: null,
    deletion: null,
  });
  assert.equal(summarize({ push: [] }).push.total, 0);
});
test('only refused connections indicate stopped services', async () => {
  const result = await health(async (port, path) => {
    if (port === 4400)
      return Response.json({
        hub: { port },
        auth: { host: '127.0.0.1', port: 9099 },
        storage: { host: '127.0.0.1', port: 9199 },
      });
    if (port === 9099) return new Response('ok');
    if (port === 8080) throw new Error('timeout');
    if (port === 9199 && path === '/v0/') return Response.json({ emulator: 'storage' });
    if (port === 8081) throw new Error('refused', { cause: { code: 'ECONNREFUSED' } });
    return new Response('other');
  });
  assert.deepEqual(result, {
    hub: '正常',
    auth: '正常',
    storage: '正常',
    firestore: '取得不能',
    functions: '取得不能',
    web: '停止',
  });
});
test('unrecognized responses never imply readiness', async () => {
  const results = await health(async () => new Response('unrelated'));
  assert.ok(Object.values(results).every((v) => v === '取得不能'));
});
