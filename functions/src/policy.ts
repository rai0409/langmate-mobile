import { createHash } from 'node:crypto';
import {
  FieldValue,
  Timestamp,
  type Firestore,
  type Transaction,
  type DocumentData,
} from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import policy from './documents.json';

export const version = policy.version;
export const hash = createHash('sha256').update(JSON.stringify(policy)).digest('hex');
export const receipt = (db: Firestore, uid: string) =>
  db.collection('policyReceipts').doc(uid).collection('versions').doc(version);
export function validReceipt(d: DocumentData | undefined, uid: string) {
  return (
    !!d &&
    d.uid === uid &&
    d.version === version &&
    d.hash === hash &&
    d.adult === true &&
    d.acceptedAt instanceof Timestamp &&
    d.status === policy.status
  );
}
export async function accepted(db: Firestore, tx: Transaction, uid: string) {
  return validReceipt((await tx.get(receipt(db, uid))).data(), uid);
}
export async function accept(
  db: Firestore,
  tx: Transaction,
  uid: string,
  d: Record<string, unknown>,
) {
  if (
    d.version !== version ||
    d.hash !== hash ||
    d.adult !== true ||
    d.agree !== true ||
    policy.status !== 'draft'
  )
    throw new HttpsError('failed-precondition', 'Check the current terms and age requirement.');
  const ref = receipt(db, uid);
  const old = await tx.get(ref);
  if (old.exists && !validReceipt(old.data(), uid))
    throw new HttpsError('failed-precondition', 'Review required.');
  if (!old.exists)
    tx.create(ref, {
      uid,
      version,
      hash,
      adult: true,
      status: policy.status,
      acceptedAt: FieldValue.serverTimestamp(),
    });
  return { version, hash };
}
export function premium(d: DocumentData | undefined, uid: string, now = Date.now()) {
  return (
    !!d &&
    d.uid === uid &&
    d.active === true &&
    d.plan === 'premium' &&
    d.expiresAt instanceof Timestamp &&
    d.expiresAt.toMillis() > now
  );
}
