// Positive legacy fixtures only. Never replace an existing receipt or repair a negative control.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const load = createRequire(new URL('../functions/package.json', import.meta.url));

export async function seedCurrentConsent(db, ...members) {
  assert.equal(load('./lib/config/isolation').localRuntime(), true);
  assert.equal(db.projectId, 'demo-langmate');
  const { FieldValue } = load('firebase-admin/firestore');
  const version = 'ja-2026-12-14-draft1';
  const batch = db.batch();
  for (const uid of members) {
    batch.create(db.doc(`policyReceipts/${uid}/versions/${version}`), {
      uid,
      version,
      status: 'draft',
      hash: '9e14948e9fd0b9feef7fee5e028cb606b1c868083121df83d794e0218ab1d60c',
      adult: true,
      acceptedAt: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();
}
