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
function validUid(uid: string) {
  return typeof uid === 'string' && uid.length > 0 && uid.length <= 128 && !uid.includes('/');
}
export function validReceipt(d: DocumentData | undefined, uid: string, readTime?: Timestamp) {
  return (
    !!d &&
    validUid(uid) &&
    d.uid === uid &&
    d.version === version &&
    d.hash === hash &&
    d.adult === true &&
    d.acceptedAt instanceof Timestamp &&
    d.acceptedAt.valueOf() > Timestamp.fromMillis(0).valueOf() &&
    (!readTime || d.acceptedAt.valueOf() <= readTime.valueOf()) &&
    d.status === policy.status
  );
}
// Use the transaction's server observation time, including on SDK retries.
export async function accepted(db: Firestore, tx: Transaction, uid: string, peer?: string) {
  const members = peer === undefined ? [uid] : [uid, peer];
  if (!members.every(validUid)) return false;
  const records = await tx.getAll(...members.map((member) => receipt(db, member)));
  return records.every((record, i) => validReceipt(record.data(), members[i], record.readTime));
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
  if (old.exists && !validReceipt(old.data(), uid, old.readTime))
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
