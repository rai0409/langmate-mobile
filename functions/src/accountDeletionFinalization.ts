import { externalDeliveryEvidence } from './notificationOutbox';
import { localRuntime } from './config/isolation';
import { randomUUID } from 'node:crypto';
import { getAuth } from 'firebase-admin/auth';
import { getStorage } from 'firebase-admin/storage';
import {
  FieldPath,
  FieldValue,
  Timestamp,
  type DocumentSnapshot,
  type Query,
  type QueryDocumentSnapshot,
} from 'firebase-admin/firestore';
import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { snapshotGeneration } from './accountAccess';

type Observation =
  | 'absent'
  | 'present'
  | 'identity_unknown'
  | 'read_failed'
  | 'partial_read_failed'
  | 'limit_reached'
  | 'external_unknown'
  | 'pending'
  | 'scope_undecided';
const pageSize = 100;
const pageLimit = 50;

export async function inspectPages<T, C>(
  read: (cursor?: C) => Promise<{ items: T[]; next?: C }>,
  inspect: (item: T) => Observation | Promise<Observation>,
): Promise<Observation> {
  let cursor: C | undefined;
  let observed: Observation = 'absent';
  for (let i = 0; i < pageLimit; i++) {
    try {
      const page = await read(cursor);
      for (const item of page.items) {
        const result = await inspect(item);
        if (result === 'read_failed') return result;
        if (result !== 'absent' && observed !== 'external_unknown') observed = result;
      }
      if (page.next === undefined) return observed;
      cursor = page.next;
    } catch {
      return i ? 'partial_read_failed' : 'read_failed';
    }
  }
  return 'limit_reached';
}

function inspectQuery(
  query: Query,
  inspect: (doc: QueryDocumentSnapshot) => Observation | Promise<Observation>,
) {
  const ordered = query.orderBy(FieldPath.documentId()).limit(pageSize);
  return inspectPages<QueryDocumentSnapshot, QueryDocumentSnapshot>(async (cursor) => {
    const page = await (cursor ? ordered.startAfter(cursor) : ordered).get();
    return { items: page.docs, next: page.size === pageSize ? page.docs.at(-1) : undefined };
  }, inspect);
}

export async function inspectAuth(read: () => Promise<unknown>): Promise<Observation> {
  try {
    await read();
    return 'identity_unknown';
  } catch (err) {
    return (err as { code?: string })?.code === 'auth/user-not-found' ? 'absent' : 'read_failed';
  }
}

function inspectPush(doc: QueryDocumentSnapshot): Observation {
  const evidence = externalDeliveryEvidence(doc.data());
  if (evidence.uncertain) return 'external_unknown';
  if (doc.get('externalDelivery')?.version === 1) return 'absent';
  const status = doc.get('status');
  if (
    status === 'skipped' ||
    status === 'permanently_failed' ||
    (status === 'sent' && doc.get('receiptStatus') === 'confirmed')
  )
    return 'absent';
  if (
    status === 'pending' ||
    status === 'retryable_failed' ||
    (status === 'processing' && doc.get('deliveryPhase') === 'claimed')
  )
    return 'pending';
  return 'external_unknown';
}

async function documentPresence(read: () => Promise<DocumentSnapshot>): Promise<Observation> {
  try {
    return (await read()).exists ? 'present' : 'absent';
  } catch {
    return 'read_failed';
  }
}

export function finalizationReasons(results: Record<string, Observation>) {
  const reasons = [
    'late_upload_path_open',
    'cloud_validation_missing',
    'orphan_member_state_scope_unconfirmed',
    'policy_unapproved',
    'operational_evidence_missing',
  ];
  for (const [category, outcome] of Object.entries(results))
    if (outcome !== 'absent') reasons.push(category + '_' + outcome);
  return reasons;
}

// There is no trusted evidence issuer or authorized notification destination yet.
export function completionNotificationEligible(_state: unknown): boolean {
  return false;
}

export async function reconcileDeletion(event: DocumentSnapshot, previousRun?: string) {
  if (!localRuntime()) return 'dispatch_disabled';
  const db = event.ref.firestore;
  const uid = event.id;
  const generation = snapshotGeneration(event);
  if (
    !generation ||
    event.get('requestGeneration') !== generation ||
    ['uid', 'requestId', 'requestedBy'].some((field) => event.get(field) !== uid)
  )
    return 'invalid_request';
  const complete = event.get('status') === 'completed';
  if (
    !complete &&
    !(
      event.get('externalOperation') != null &&
      ['permanently_failed', 'retryable_failed'].includes(event.get('status'))
    )
  )
    return 'state_changed';
  const record = db.collection('accountDeletionFinalizations').doc(uid);
  const runId = randomUUID();
  const start = await db.runTransaction(async (tx) => {
    const [request, prior] = await tx.getAll(event.ref, record);
    if (snapshotGeneration(request) !== generation) return 'generation_mismatch';
    if (!request.updateTime?.isEqual(event.updateTime!)) return 'state_changed';
    const sameVersion =
      prior.get('generation') === generation &&
      prior.get('sourceVersion')?.isEqual(event.updateTime);
    // An internal recheck names the observation it replaces; duplicate events never supersede it.
    if (previousRun !== undefined) {
      if (!sameVersion || prior.get('runId') !== previousRun) return 'state_changed';
    } else if (sameVersion) return 'duplicate';
    tx.set(record, {
      generation,
      runId,
      version: 1,
      sourceVersion: event.updateTime,
      status: 'pending_verification',
      startedAt: FieldValue.serverTimestamp(),
    });
    return 'started';
  });
  if (start !== 'started') return start;
  const prefix = 'profilePhotos/' + uid + '/';
  const results: Record<string, Observation> = {};
  results.policyReceiptRetention = 'scope_undecided';
  results.moderationRetention = 'scope_undecided';
  for (const [collection, field] of [
    ['reports', 'reporterUid'],
    ['reports', 'reportedUid'],
    ['reportReviews', 'target'],
    ['reportReviews', 'reporter'],
    ['reportReviews', 'assignee'],
    ['moderationAppeals', 'target'],
    ['moderationAppeals', 'original'],
    ['moderationAudit', 'uid'],
    ['moderationAudit', 'target'],
    ['usageLimits', 'uid'],
    ['userModerationStatus', 'decider'],
  ]) {
    results[collection + '_' + field] = await inspectQuery(
      db.collection(collection).where(field, '==', uid).select(),
      () => 'scope_undecided',
    );
  }
  for (const collection of ['moderationRoles', 'userModerationStatus'])
    results[collection] = await documentPresence(() => db.doc(collection + '/' + uid).get());
  results.auth = await inspectAuth(() => getAuth().getUser(uid));
  results.profile = await documentPresence(() => db.doc('profiles/' + uid).get());
  results.tokens = await inspectQuery(
    db.collection('users/' + uid + '/pushTokens').select(),
    () => 'present',
  );
  if (results.tokens === 'absent')
    results.tokens = await inspectQuery(
      db.collection('pushTokenOwners').where('uid', '==', uid).select(),
      () => 'present',
    );
  results.memberState = await inspectQuery(
    db.collection('matches').where('memberUids', 'array-contains', uid).select(),
    (doc) => documentPresence(() => doc.ref.collection('memberStates').doc(uid).get()),
  );
  results.storage = await inspectPages<string, string>(
    async (pageToken) => {
      const [files, next] = await getStorage()
        .bucket()
        .getFiles({ prefix, pageToken, autoPaginate: false, maxResults: pageSize });
      return { items: files.map((file) => file.name), next: next?.pageToken };
    },
    (name) => (name.startsWith(prefix) ? 'present' : 'identity_unknown'),
  );
  for (const field of ['senderUid', 'recipientUid'])
    results[field] = await inspectQuery(
      db
        .collection('notificationOutbox')
        .where(field, '==', uid)
        .select(
          'status',
          'deliveryPhase',
          'receiptStatus',
          'externalDelivery',
          'devices',
          'ticketIds',
          'receiptResults',
          'retryCount',
          'providerResponse',
        ),
      inspectPush,
    );
  const entitlement = await documentPresence(() => db.doc('entitlements/' + uid).get());
  results.entitlement = entitlement === 'present' ? 'scope_undecided' : entitlement;
  const reservation = event.get('externalOperation');
  const reservationKey =
    reservation === 'auth' || reservation === 'storage'
      ? reservation + 'Reservation'
      : 'reservation';
  results[reservationKey] = reservation === null ? 'absent' : 'external_unknown';
  results.worker =
    complete &&
    event.get('completedAt') instanceof Timestamp &&
    ['tokens', 'outbox', 'storage', 'profile', 'auth'].every(
      (step) => event.get('steps.' + step) === 'completed',
    )
      ? 'absent'
      : 'identity_unknown';
  return finishObservation(event, generation, runId, results);
}

export function finishObservation(
  event: DocumentSnapshot,
  generation: string,
  runId: string,
  results: Record<string, Observation>,
) {
  if (!localRuntime()) return 'dispatch_disabled';
  const db = event.ref.firestore;
  const record = db.collection('accountDeletionFinalizations').doc(event.id);
  return db.runTransaction(async (tx) => {
    const [request, prior] = await tx.getAll(event.ref, record);
    if (snapshotGeneration(request) !== generation) return 'generation_mismatch';
    if (
      !request.updateTime?.isEqual(event.updateTime!) ||
      prior.get('generation') !== generation ||
      !request.updateTime.isEqual(prior.get('sourceVersion')) ||
      prior.get('runId') !== runId ||
      prior.get('status') !== 'pending_verification'
    )
      return 'state_changed';
    tx.update(record, {
      status: 'verification_blocked',
      finishedAt: FieldValue.serverTimestamp(),
      results,
      reasons: finalizationReasons(results),
    });
    return 'verification_blocked';
  });
}

// One observation on entry to a terminal or uncertain state. Writes target another collection.
export const observeDeletionOutcome = onDocumentUpdated(
  {
    document: 'accountDeletionRequests/{uid}',
    retry: false,
    maxInstances: 2,
    concurrency: 1,
  },
  async (event) => {
    const change = event.data;
    if (!change || change.before.get('status') === change.after.get('status')) return;
    await reconcileDeletion(change.after);
  },
);
