import { localRuntime } from './config/isolation';
import { createHash, randomUUID } from 'node:crypto';
import {
  FieldValue,
  Timestamp,
  getFirestore,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
  type Transaction,
} from 'firebase-admin/firestore';
import { error as logError } from 'firebase-functions/logger';
import { getAuth } from 'firebase-admin/auth';
import { getStorage } from 'firebase-admin/storage';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';

import { generationOf, snapshotGeneration, safeIntake } from './accountAccess';
import { externalDeliveryEvidence, interruptedDelivery } from './notificationOutbox';
export { snapshotGeneration } from './accountAccess';

export const GRACE_PERIOD_MS = Number(
  process.env.ACCOUNT_DELETION_GRACE_MS ?? 7 * 24 * 60 * 60 * 1000,
);
export const LEASE_MS = 5 * 60 * 1000;
export const MAX_ATTEMPTS = 5;
export const SCHEDULER_CONCURRENCY = 4;
const PAGE_SIZE = 100;
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
export const backoffMs = (n: number) => Math.min(3600000, 30000 * 2 ** Math.max(0, n - 1));

function millis(value: Timestamp | undefined) {
  return value instanceof Timestamp ? value.toMillis() : NaN;
}

export function canClaimDeletion(snap: DocumentSnapshot, now = Date.now()): boolean {
  const d = snap.data();
  const generation = snapshotGeneration(snap);
  if (
    !d ||
    !generation ||
    d.uid !== snap.id ||
    d.requestId !== snap.id ||
    d.requestedBy !== snap.id ||
    !(d.scheduledFor instanceof Timestamp) ||
    d.scheduledFor.toMillis() > now ||
    (d.requestGeneration !== undefined && d.requestGeneration !== generation)
  )
    return false;
  if (d.externalOperation != null || d.completedAt != null || d.cancelledAt != null) return false;
  const attempt = d.attemptCount === undefined ? 0 : d.attemptCount;
  if (!Number.isSafeInteger(attempt) || attempt < 0 || attempt >= MAX_ATTEMPTS) return false;
  if (d.status === 'processing' || d.status === 'retryable_failed') {
    // V1 had no durable record of external RPCs. Only V2 claims can be recovered.
    const knownOwner =
      d.externalOperation === null &&
      attempt > 0 &&
      typeof d.requestGeneration === 'string' &&
      typeof d.leaseOwner === 'string' &&
      d.leaseOwner.length > 0 &&
      d.leaseOwner !== 'worker' &&
      d.processingStartedAt instanceof Timestamp;
    if (!knownOwner) return false;
    return d.status === 'processing'
      ? millis(d.leaseExpiresAt) <= now
      : d.leaseExpiresAt === null && millis(d.nextAttemptAt) <= now;
  }
  return d.status === 'scheduled' && safeIntake(snap);
}

export type DeletionTestAdapter = {
  deletePrefix?: (uid: string) => Promise<number>;
  deleteAuth?: (uid: string) => Promise<void>;
  observe?: (step: string) => void | Promise<unknown>;
  now?: () => number;
};

type Claim = { generation: string; worker: string; attempt: number };
type ExternalOperation = 'storage' | 'auth';
class LostClaim extends Error {}

async function claimRequest(
  db: Firestore,
  ref: DocumentReference,
  now: () => number,
  expectedGeneration?: string,
) {
  const worker = randomUUID();
  return db.runTransaction(async (tx): Promise<Claim | null> => {
    const snap = await tx.get(ref);
    const data = snap.data();
    const time = now();
    if (!data || !canClaimDeletion(snap, time)) return null;
    const generation = snapshotGeneration(snap)!;
    if (expectedGeneration !== undefined && expectedGeneration !== generation) return null;
    // Discovery queries cannot join each profile to its owner's deletion request.
    const profile = db.doc('profiles/' + ref.id);
    if ((await tx.get(profile)).get('isDiscoverable') === true) {
      tx.update(profile, { isDiscoverable: false });
    }
    const attempt = (data.attemptCount ?? 0) + 1;
    tx.update(ref, {
      status: 'processing',
      requestGeneration: generation,
      leaseOwner: worker,
      externalOperation: null,
      attemptCount: attempt,
      processingStartedAt: FieldValue.serverTimestamp(),
      leaseExpiresAt: Timestamp.fromMillis(time + LEASE_MS),
    });
    return { generation, worker, attempt };
  });
}

// Every Firestore side effect shares its commit with this ownership read.
function withClaim<T>(
  ref: DocumentReference,
  claim: Claim,
  now: () => number,
  operation: ExternalOperation | null,
  work: (tx: Transaction) => Promise<T> | T,
) {
  return ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.data();
    const time = now();
    if (
      !snap.createTime ||
      snapshotGeneration(snap) !== claim.generation ||
      !d ||
      d.uid !== ref.id ||
      d.status !== 'processing' ||
      d.requestGeneration !== claim.generation ||
      d.leaseOwner !== claim.worker ||
      d.attemptCount !== claim.attempt ||
      !(millis(d.leaseExpiresAt) > time) ||
      d.externalOperation !== operation
    )
      throw new LostClaim();
    return work(tx);
  });
}

export async function deleteProfilePhotos(
  uid: string,
  renewReservation: () => Promise<void>,
  testBucket?: ReturnType<ReturnType<typeof getStorage>['bucket']>,
) {
  if (!uid || uid.includes('/') || uid === '.' || uid === '..')
    throw new Error('Invalid photo owner');
  if (!localRuntime()) throw new Error('Storage dispatch is disabled.');
  const bucket = testBucket ?? getStorage().bucket();
  if (bucket.name !== 'demo-langmate.appspot.com')
    throw new Error('Storage bucket is not approved.');
  const prefix = 'profilePhotos/' + uid + '/';
  const [files] = await bucket.getFiles({ prefix });
  // Await each RPC. A failed call must never leave sibling deletes running in the background.
  for (const file of files) {
    if (!file.name.startsWith(prefix) || file.name.length === prefix.length)
      throw new Error('Unexpected photo path');
    const generation = file.metadata.generation;
    if (typeof generation !== 'string' || !/^[1-9][0-9]*$/.test(generation))
      throw new Error('Missing storage object generation');
    await renewReservation();
    await file.delete({ ignoreNotFound: true, ifGenerationMatch: generation });
  }
  return files.length;
}

export async function processDeletion(
  uid: string,
  db = getFirestore(),
  adapter?: DeletionTestAdapter,
  expectedGeneration?: string,
): Promise<void> {
  if (!localRuntime()) return;
  const ref = db.doc('accountDeletionRequests/' + uid);
  const now = adapter?.now ?? Date.now;
  const claim = await claimRequest(db, ref, now, expectedGeneration);
  if (!claim) return;
  let operation: ExternalOperation | null = null;
  const owned = <T>(work: (tx: Transaction) => T | Promise<T>) =>
    withClaim(ref, claim, now, operation, work);
  const renew = () => Timestamp.fromMillis(now() + LEASE_MS);
  const audit = (
    tx: Transaction,
    step: string,
    status: string,
    summary: Record<string, number> = {},
  ) => {
    const uidHash = hash(uid);
    const id = [uidHash, claim.generation, claim.attempt, step].join('-');
    tx.set(db.collection('accountDeletionAudit').doc(id), {
      uidHash,
      processorVersion: '2',
      step,
      status,
      attempt: claim.attempt,
      summary,
      at: FieldValue.serverTimestamp(),
    });
  };
  async function eachPage(
    query: Query,
    apply: (tx: Transaction, doc: QueryDocumentSnapshot) => void,
  ) {
    let cursor: QueryDocumentSnapshot | undefined;
    let count = 0;
    do {
      const page = cursor ? query.startAfter(cursor).limit(PAGE_SIZE) : query.limit(PAGE_SIZE);
      const docs = await owned(async (tx) => {
        const result = await tx.get(page);
        for (const doc of result.docs) apply(tx, doc);
        tx.update(ref, { leaseExpiresAt: renew() });
        return result.docs;
      });
      count += docs.length;
      cursor = docs.length === PAGE_SIZE ? docs[docs.length - 1] : undefined;
    } while (cursor);
    return count;
  }
  async function reserveExternal(step: ExternalOperation) {
    await owned((tx) => tx.update(ref, { externalOperation: step, leaseExpiresAt: renew() }));
    operation = step;
  }
  try {
    await adapter?.observe?.('tokens');
    const tokens = await eachPage(db.collection('users/' + uid + '/pushTokens'), (tx, doc) =>
      tx.update(doc.ref, {
        enabled: false,
        token: FieldValue.delete(),
        invalidatedAt: FieldValue.serverTimestamp(),
        invalidReason: 'account_deleted',
      }),
    );
    await adapter?.observe?.('outbox');
    for (const field of ['recipientUid', 'senderUid']) {
      await eachPage(db.collection('notificationOutbox').where(field, '==', uid), (tx, doc) => {
        const status = doc.get('status');
        const evidence = externalDeliveryEvidence(doc.data());
        const interrupted = ['pending', 'processing', 'retryable_failed'].includes(status);
        tx.update(doc.ref, {
          ...(interrupted ? interruptedDelivery(status, doc.get('deliveryPhase')) : {}),
          ...(evidence.accepted ? { status: 'sent' } : {}),
          externalDelivery: evidence,
          devices: FieldValue.delete(),
          ticketIds: FieldValue.delete(),
          ticketTokenIds: FieldValue.delete(),
          receiptResults: FieldValue.delete(),
          providerResponse: FieldValue.delete(),
          receiptStatus: evidence.uncertain ? 'receipt_unknown' : 'skipped',
        });
      });
    }
    await eachPage(db.collection('pushTokenOwners').where('uid', '==', uid), (tx, doc) =>
      tx.delete(doc.ref),
    );
    // Owner-scoped installation records can be removed after disabling delivery.
    await eachPage(db.collection('users/' + uid + '/pushTokens'), (tx, doc) => tx.delete(doc.ref));
    // A member state is private to its path UID; the match and peer state are shared history.
    await eachPage(db.collection('matches').where('memberUids', 'array-contains', uid), (tx, doc) =>
      tx.delete(doc.ref.collection('memberStates').doc(uid)),
    );
    await adapter?.observe?.('storage');
    await reserveExternal('storage');
    const images = adapter?.deletePrefix
      ? await adapter.deletePrefix(uid)
      : await deleteProfilePhotos(uid, async () => {
          await owned((tx) => tx.update(ref, { leaseExpiresAt: renew() }));
        });
    await owned((tx) => {
      tx.delete(db.doc('profiles/' + uid));
      tx.update(ref, { externalOperation: null, leaseExpiresAt: renew() });
    });
    operation = null;
    await owned((tx) => audit(tx, 'data_cleanup', 'completed', { tokens, images }));
    await adapter?.observe?.('auth');
    await reserveExternal('auth');
    try {
      if (adapter?.deleteAuth) await adapter.deleteAuth(uid);
      else await getAuth().deleteUser(uid);
    } catch (error) {
      if ((error as { code?: string })?.code !== 'auth/user-not-found') throw error;
    }
    await adapter?.observe?.('completion_audit');
    await owned((tx) => {
      audit(tx, 'completion', 'completed');
      tx.update(ref, {
        status: 'completed',
        completedAt: FieldValue.serverTimestamp(),
        leaseExpiresAt: null,
        externalOperation: null,
        steps: {
          tokens: 'completed',
          outbox: 'completed',
          storage: 'completed',
          profile: 'completed',
          auth: 'completed',
        },
      });
    });
    await adapter?.observe?.('completed');
  } catch (error) {
    if (error instanceof LostClaim) return;
    const status = claim.attempt >= MAX_ATTEMPTS ? 'permanently_failed' : 'retryable_failed';
    try {
      await owned((tx) => {
        audit(tx, 'processor', status);
        tx.update(ref, {
          status,
          nextAttemptAt: Timestamp.fromMillis(now() + backoffMs(claim.attempt)),
          lastErrorCode: operation ? 'external_outcome_unconfirmed' : 'processor_failure',
          lastErrorAt: FieldValue.serverTimestamp(),
          leaseExpiresAt: null,
        });
      });
    } catch (failure) {
      if (!(failure instanceof LostClaim)) throw failure;
    }
  }
}

export async function processDueRequests(db: Firestore, adapter?: DeletionTestAdapter) {
  if (!localRuntime()) return;
  const requests = db.collection('accountDeletionRequests');
  const cutoff = Timestamp.fromMillis(adapter?.now?.() ?? Date.now());
  async function scan(query: Query, legacyScheduledOnly = false) {
    let cursor: QueryDocumentSnapshot | undefined;
    do {
      const page = await (cursor ? query.startAfter(cursor) : query).limit(PAGE_SIZE).get();
      const due = page.docs.filter(
        (s) =>
          (!legacyScheduledOnly || s.get('nextAttemptAt') === undefined) &&
          canClaimDeletion(s, cutoff.toMillis()),
      );
      for (let start = 0; start < due.length; start += SCHEDULER_CONCURRENCY) {
        const group = due.slice(start, start + SCHEDULER_CONCURRENCY);
        const outcomes = await Promise.allSettled(
          group.map((s) => processDeletion(s.id, db, adapter, snapshotGeneration(s))),
        );
        outcomes.forEach((outcome, index) => {
          if (outcome.status === 'rejected')
            logError('account_deletion_dispatch_failed', { requestHash: hash(group[index].id) });
        });
      }
      cursor = page.size === PAGE_SIZE ? page.docs[page.size - 1] : undefined;
    } while (cursor);
  }
  await scan(
    requests
      .where('status', '==', 'processing')
      .where('leaseExpiresAt', '<=', cutoff)
      .orderBy('leaseExpiresAt'),
  );
  await scan(
    requests
      .where('status', 'in', ['scheduled', 'retryable_failed'])
      .where('nextAttemptAt', '<=', cutoff)
      .orderBy('nextAttemptAt'),
  );
  // An ordered query omits documents without that field. V1 may have only scheduledFor.
  await scan(
    requests
      .where('status', '==', 'scheduled')
      .where('scheduledFor', '<=', cutoff)
      .orderBy('scheduledFor'),
    true,
  );
}
export const processAccountDeletionRequests = onSchedule('every 5 minutes', async () => {
  await processDueRequests(getFirestore());
});

export async function scheduleCreatedRequest(event: DocumentSnapshot) {
  if (!localRuntime()) return;
  if (!event.createTime || event.get('status') !== 'requested') return;
  const created = event.createTime;
  const ref = event.ref;
  await ref.firestore.runTransaction(async (tx) => {
    const current = await tx.get(ref);
    const d = current.data();
    if (
      !current.createTime?.isEqual(created) ||
      !event.updateTime ||
      !current.updateTime?.isEqual(event.updateTime) ||
      d?.uid !== ref.id ||
      d.status !== 'requested' ||
      d.lifecycleVersion !== undefined ||
      d.requestGeneration !== undefined
    )
      return;
    if (!Number.isSafeInteger(GRACE_PERIOD_MS) || GRACE_PERIOD_MS < 0)
      throw new Error('Invalid deletion grace period');
    const due = Timestamp.fromMillis(created.toMillis() + GRACE_PERIOD_MS);
    tx.update(ref, {
      status: 'scheduled',
      requestGeneration: generationOf(created),
      scheduledFor: due,
      nextAttemptAt: due,
    });
  });
}
export const scheduleAccountDeletionRequest = onDocumentCreated(
  'accountDeletionRequests/{uid}',
  async (event) => {
    if (event.data) await scheduleCreatedRequest(event.data);
  },
);
