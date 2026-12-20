import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

test('FIX02 diagnostic object excludes synthetic identifiers and free text', () => {
  const source = readFileSync('src/utils/errorLogging.ts', 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const api = {},
    warnings = [];
  new Function('exports', '__DEV__', 'console', js)(api, true, {
    warn: (...args) => warnings.push(args),
  });
  const error = Object.assign(new Error('会話の合成自由文'), { code: 'permission-denied' });
  const diag = api.logAppError('ChatScreen.send', error, {
    uid: 'PrivateActor',
    trace: { participant: 'SyntheticPeer', notes: ['合成相談文'] },
  });
  assert.equal(diag.category, 'permission_denied');
  assert.equal(api.getSafeErrorMessage(error), 'You do not have permission to do that.');
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], [
    '[Pairchi:error]',
    { category: 'permission_denied', timestamp: diag.timestamp },
  ]);
  assert.equal(new Date(diag.timestamp).toISOString(), diag.timestamp);
  const serialized = JSON.stringify(diag);
  assert.equal(serialized.includes('PrivateActor'), false);
  const leaked = ['会話の合成自由文', 'SyntheticPeer', '合成相談文'].map((marker) =>
    serialized.includes(marker),
  );
  assert.deepEqual(
    leaked,
    [false, false, false],
    'PR08 FIX02: error.message, metadata participant, metadata notes',
  );
});
