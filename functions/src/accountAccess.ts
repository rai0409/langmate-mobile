import { normal } from './moderationPolicy';
import {
  Timestamp,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from 'firebase-admin/firestore';
export function generationOf(time: Timestamp) {
  return time.seconds + ':' + time.nanoseconds;
}

export function snapshotGeneration(snap: DocumentSnapshot): string | undefined {
  if (!snap.exists || !snap.createTime) return undefined;
  const version = snap.get('lifecycleVersion');
  if (version === undefined) return generationOf(snap.createTime);
  const generation = snap.get('requestGeneration');
  return version === 2 &&
    typeof generation === 'string' &&
    /^v2:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(generation)
    ? generation
    : undefined;
}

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

// Read the same document that claimRequest changes, in the transaction that writes user data.
export async function intakeAvailable(db: Firestore, tx: Transaction, ...uids: string[]) {
  const requests = await tx.getAll(
    ...[...new Set(uids)].map((uid) => db.collection('accountDeletionRequests').doc(uid)),
  );
  return requests.every((snap) => !snap.exists || safeIntake(snap));
}

export function safeIntake(snap: DocumentSnapshot) {
  const d = snap.data()!;
  const generation = snapshotGeneration(snap);
  return (
    !!generation &&
    Object.keys(d).every((k) => intakeFields.has(k)) &&
    d.uid === snap.id &&
    d.requestId === snap.id &&
    d.requestedBy === snap.id &&
    d.scheduledFor instanceof Timestamp &&
    (d.requestGeneration === undefined || d.requestGeneration === generation) &&
    (d.nextAttemptAt === undefined ||
      (d.nextAttemptAt instanceof Timestamp && d.nextAttemptAt.isEqual(d.scheduledFor))) &&
    (d.lifecycleVersion === undefined
      ? d.previousGeneration === undefined
      : d.nextAttemptAt instanceof Timestamp &&
        d.requestedAt instanceof Timestamp &&
        d.scheduledFor.valueOf() >= d.requestedAt.valueOf() &&
        d.updatedAt instanceof Timestamp &&
        (d.previousGeneration === null || typeof d.previousGeneration === 'string')) &&
    ((d.status === 'scheduled' && d.cancelledAt == null) ||
      (d.status === 'cancelled' && d.cancelledAt instanceof Timestamp))
  );
}

export async function accountsAvailable(db: Firestore, tx: Transaction, ...uids: string[]) {
  if (!(await intakeAvailable(db, tx, ...uids))) return false;
  const states = await tx.getAll(
    ...[...new Set(uids)].map((uid) => db.doc('userModerationStatus/' + uid)),
  );
  return states.every((doc) => normal(doc.data(), doc.id));
}
