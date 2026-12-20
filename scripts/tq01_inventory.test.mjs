import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('OPS-01 mandatory processing paths have a nonempty inventory and bounded transfers', () => {
  const { records } = JSON.parse(
    readFileSync(new URL('../docs/data-inventory.json', import.meta.url), 'utf8'),
  );
  // Baseline commitments for sensitive paths. Additions are allowed.
  const commitments = [
    ['src/context/AuthContext.tsx', 'UID', 'Firebase Auth'],
    ['functions/src/policy.ts', '18歳以上申告', 'Firestore'],
    ['functions/src/safety.ts', '通報原本', '許可担当者'],
    ['functions/src/moderation.ts', '証拠参照', '許可担当者'],
    ['functions/src/accountDeletionFinalization.ts', '退会世代', 'Firestore'],
    ['functions/src/pushProcessor.ts', '配送状態', '実Expo/APNs/FCM停止'],
    ['src/utils/errorLogging.ts', '分類', '外部出力なし'],
  ];
  for (const [path, field, transfer] of commitments) {
    const matches = records.filter((r) => r.source === path && r.fields.includes(field));
    assert.equal(matches.length, 1, path);
    const [record] = matches;
    assert.ok(record.transfer.includes(transfer), path);
    assert.ok(record.retention.trim() && record.purpose.trim(), path);
  }
});
