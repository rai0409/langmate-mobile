import { randomUUID } from 'node:crypto';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { onCall, HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { GRACE_PERIOD_MS, snapshotGeneration } from './accountDeletionProcessor';

// Only these intake fields are safe to replace after an explicit cancellation.
const intakeFields = new Set([
  'uid',
  'requestId',
  'requestedBy',
  'status',
  'reasonCategory',
  'retentionPolicyVersion',
  'requestedAt',
  'updatedAt',
  'scheduledFor',
  'nextAttemptAt',
  'cancelledAt',
  'requestGeneration',
  'lifecycleVersion',
  'previousGeneration',
]);

export function requireRecentAuth(token: { auth_time?: unknown }, now: number) {
  const value = token.auth_time;
  const age = now - Number(value) * 1000;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    age < 0 ||
    age > 300000
  )
    throw new HttpsError('failed-precondition', 'Sign in again to request deletion.');
}

function conflict(): never {
  throw new HttpsError('failed-precondition', 'Reload the current deletion request.');
}

export async function changeRequest(
  db: Firestore,
  uid: string,
  cancel: boolean,
  expected: string | null,
  token: { auth_time?: unknown },
  now = Date.now,
) {
  const ref = db.collection('accountDeletionRequests').doc(uid);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.data();
    const time = now();
    if (!cancel) requireRecentAuth(token, time);
    if (d) {
      if (
        Object.keys(d).some((key) => !intakeFields.has(key)) ||
        d.uid !== uid ||
        d.requestedBy !== uid ||
        d.requestId !== uid ||
        !snapshotGeneration(snap) ||
        (d.requestGeneration !== undefined && d.requestGeneration !== snapshotGeneration(snap)) ||
        !(d.scheduledFor instanceof Timestamp)
      )
        conflict();
      const generation = d.requestGeneration ?? null;
      if (d.status === 'scheduled' && d.cancelledAt == null) {
        if (cancel) {
          if (expected !== generation) conflict();
          tx.update(ref, {
            status: 'cancelled',
            cancelledAt: Timestamp.fromMillis(time),
            updatedAt: Timestamp.fromMillis(time),
          });
        } else if (expected !== null && expected !== d.previousGeneration) conflict();
        return;
      }
      if (
        d.status !== 'cancelled' ||
        !(d.cancelledAt instanceof Timestamp) ||
        cancel ||
        expected !== (generation ?? 'legacy-cancelled')
      )
        conflict();
    } else if (cancel || expected !== null) conflict();
    if (!Number.isSafeInteger(GRACE_PERIOD_MS) || GRACE_PERIOD_MS < 0)
      throw new Error('Invalid grace period');
    const due = Timestamp.fromMillis(time + GRACE_PERIOD_MS);
    const stamp = Timestamp.fromMillis(time);
    tx.set(ref, {
      uid,
      requestId: uid,
      requestedBy: uid,
      status: 'scheduled',
      reasonCategory: 'user_requested',
      retentionPolicyVersion: 'draft-1',
      requestedAt: stamp,
      updatedAt: stamp,
      scheduledFor: due,
      nextAttemptAt: due,
      lifecycleVersion: 2,
      previousGeneration: expected,
      requestGeneration: 'v2:' + randomUUID(),
    });
  });
}

async function handle(request: CallableRequest, cancel: boolean) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in again.');
  const data = request.data;
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).some((k) => k !== 'generation' && k !== 'uid') ||
    !(data.generation === null || typeof data.generation === 'string')
  )
    throw new HttpsError('invalid-argument', 'Invalid request.');
  // The optional client UID binds UI intent across a sign-in change. Only the token selects the document.
  if ('uid' in data && data.uid !== request.auth.uid)
    throw new HttpsError('permission-denied', 'Account changed. Sign in again.');
  const bearer = request.rawRequest.get('authorization')?.match(/^Bearer (\S+)$/i);
  if (!bearer) throw new HttpsError('unauthenticated', 'Sign in again.');
  const token = await getAuth()
    .verifyIdToken(bearer[1], true)
    .catch(() => {
      throw new HttpsError('unauthenticated', 'Sign in again.');
    });
  if (token.uid !== request.auth.uid) throw new HttpsError('unauthenticated', 'Sign in again.');
  await changeRequest(getFirestore(), token.uid, cancel, data.generation, token);
  return { ok: true };
}
export const requestAccountDeletion = onCall((request) => handle(request, false));
export const cancelAccountDeletion = onCall((request) => handle(request, true));
