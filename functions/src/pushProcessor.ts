import { localRuntime } from './config/isolation';
import { accountsAvailable } from './accountAccess';
import { accepted } from './policy';
import { createHash, randomUUID } from 'node:crypto';
import {
  FieldValue,
  FieldPath,
  Timestamp,
  type Firestore,
  type Transaction,
  type DocumentReference,
  type DocumentSnapshot,
  type UpdateData,
  type DocumentData,
} from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import {
  interruptedDelivery,
  OUTBOX_STATUS_PERMANENTLY_FAILED,
  OUTBOX_STATUS_PROCESSING,
  OUTBOX_STATUS_RETRYABLE_FAILED,
  OUTBOX_STATUS_SENT,
  OUTBOX_STATUS_SKIPPED,
  type NotificationOutboxStatus,
} from './notificationOutbox';
import { getPushProvider } from './push/factory';
import {
  isExpoPushToken,
  makeMessagePayload,
  MAX_PUSH_RETRIES,
  MAX_RECEIPT_CHECKS,
  PROCESSING_LEASE_MS,
  retryDelayMs,
  type PushProvider,
  type PushTarget,
} from './push/provider';

type Outbox = {
  deliveryAttemptId?: string;
  type?: string;
  matchId?: string;
  messageId?: string;
  senderUid?: string;
  recipientUid?: string;
  idempotencyKey?: string;
  status?: NotificationOutboxStatus;
  retryCount?: number;
  nextAttemptAt?: Timestamp;
  leaseExpiresAt?: Timestamp;
  ticketIds?: string[];
  receiptCheckCount?: number;
  receiptResults?: Record<string, string>;
  receiptAttemptId?: string;
  deliveryPhase?: string;
  devices?: DeviceResult[];
};
type DeviceResult = {
  tokenId: string;
  generation: Timestamp | string;
  state: string;
  ticketId?: string;
  attempt: number;
  attemptId: string;
};
type PushToken = { token?: string; enabled?: boolean };

function registrationGeneration(doc: DocumentSnapshot) {
  const generation = doc.get('generation');
  return typeof generation === 'string' && generation.length ? generation : doc.updateTime!;
}

function matchesRegistration(doc: DocumentSnapshot, expected: DeviceResult['generation']) {
  if (!doc.exists || doc.get('enabled') !== true) return false;
  // A legacy timestamp only proves continuity while the exact version still exists.
  return expected instanceof Timestamp
    ? !!doc.updateTime?.isEqual(expected)
    : typeof expected === 'string' && !!expected && doc.get('generation') === expected;
}

function settledDevices(devices: DeviceResult[], fallback: string) {
  const tickets = devices.flatMap((d) => (d.ticketId ? [d.ticketId] : []));
  const unknown = devices.some((d) => d.state === 'delivery_unknown');
  return {
    devices,
    status: tickets.length ? 'sent' : unknown ? 'delivery_unknown' : fallback,
    deliverySummary: unknown
      ? tickets.length
        ? 'accepted_and_unknown'
        : 'acceptance_unknown'
      : devices.length && devices.every((d) => d.state === 'accepted')
        ? 'all_accepted'
        : tickets.length
          ? 'partially_accepted'
          : devices.some((d) => d.state === 'skipped')
            ? 'unsent_stopped'
            : 'none_accepted',
    ticketIds: tickets,
    ticketTokenIds: Object.fromEntries(
      devices.flatMap((d) => (d.ticketId ? [[d.ticketId, d.tokenId]] : [])),
    ),
    receiptStatus: tickets.length ? 'pending' : 'skipped',
    nextReceiptAttemptAt: tickets.length ? Timestamp.fromMillis(0) : null,
    receiptCheckCount: 0,
    leaseExpiresAt: null,
  };
}

function stopDelivery(row: Outbox, fallback: string, reason: string, holdReceipts = false) {
  const devices = (row.devices ?? []).map((device) => {
    if (device.state === 'dispatching') return { ...device, state: 'delivery_unknown' };
    if (device.state === 'retryable_failed') return { ...device, state: 'skipped' };
    return device;
  });
  if (!devices.length) return { status: fallback, terminalReason: reason, leaseExpiresAt: null };
  const summary = settledDevices(devices, fallback);
  return {
    ...summary,
    terminalReason: reason,
    receiptStatus:
      holdReceipts && summary.ticketIds.length ? 'receipt_unknown' : summary.receiptStatus,
  };
}

function expiredReservation(row: Outbox) {
  if (
    !Array.isArray(row.devices) ||
    !row.devices.length ||
    row.devices.some((d) => !d || typeof d.state !== 'string')
  )
    return interruptedDelivery('processing', 'dispatching');
  const devices = row.devices.map((d) =>
    d.state === 'dispatching' ? { ...d, state: 'delivery_unknown' } : d,
  );
  return {
    ...settledDevices(devices, 'delivery_unknown'),
    terminalReason: 'provider_acceptance_unknown',
  };
}

function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}
function liveLease(value: unknown) {
  return value instanceof Timestamp && value.toMillis() > Date.now();
}
function nowTimestamp(): Timestamp {
  return Timestamp.now();
}

export function canClaimOutbox(outbox: Outbox, now = nowTimestamp()): boolean {
  const due = !outbox.nextAttemptAt || outbox.nextAttemptAt.toMillis() <= now.toMillis();
  return (outbox.status === 'pending' || outbox.status === OUTBOX_STATUS_RETRYABLE_FAILED) && due;
}

async function claim(db: Firestore, outboxId: string): Promise<Outbox | null> {
  const ref = db.collection('notificationOutbox').doc(outboxId);
  return db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    if (!snapshot.exists) return null;
    const outbox = snapshot.data() as Outbox;
    if (!['pending', 'retryable_failed', 'processing'].includes(outbox.status ?? '')) return null;
    if (
      !outbox.devices &&
      ((outbox.retryCount ?? 0) > 0 || snapshot.get('providerResponse') || outbox.ticketIds?.length)
    ) {
      tx.update(ref, {
        status: 'delivery_unknown',
        terminalReason: 'legacy_targets_unproven',
        leaseExpiresAt: null,
      });
      return null;
    }
    if (
      outbox.devices !== undefined &&
      (!Array.isArray(outbox.devices) ||
        outbox.devices.length > 100 ||
        outbox.devices.some(
          (d) =>
            !d ||
            typeof d.tokenId !== 'string' ||
            (!(d.generation instanceof Timestamp) &&
              !(typeof d.generation === 'string' && d.generation.length)),
        ))
    ) {
      tx.update(ref, {
        status: 'delivery_unknown',
        terminalReason: 'corrupt_device_state',
        leaseExpiresAt: null,
      });
      return null;
    }
    if (outbox.status === OUTBOX_STATUS_PROCESSING) {
      if (
        outbox.leaseExpiresAt instanceof Timestamp &&
        outbox.leaseExpiresAt.toMillis() > Date.now()
      )
        return null;
      if (outbox.deliveryPhase !== 'claimed' || !(outbox.leaseExpiresAt instanceof Timestamp)) {
        tx.update(ref, expiredReservation(outbox));
        return null;
      }
    } else {
      if (!['pending', 'retryable_failed'].includes(outbox.status ?? '')) return null;
      if (
        (outbox.nextAttemptAt != null && !(outbox.nextAttemptAt instanceof Timestamp)) ||
        (outbox.retryCount !== undefined &&
          (!Number.isSafeInteger(outbox.retryCount) || outbox.retryCount < 0))
      ) {
        tx.update(ref, { status: 'permanently_failed', terminalReason: 'invalid_retry' });
        return null;
      }
      if (!canClaimOutbox(outbox)) return null;
    }
    if (
      !safeOutbox(outbox) ||
      outbox.idempotencyKey !== ref.id ||
      ref.id !== [outbox.type, outbox.matchId, outbox.messageId, outbox.recipientUid].join(':')
    ) {
      tx.update(ref, { status: 'permanently_failed', terminalReason: 'invalid_outbox' });
      return null;
    }
    if (safeOutbox(outbox) && !(await authorized(db, tx, outbox))) {
      tx.update(ref, stopDelivery(outbox, 'skipped', 'account_unavailable', true));
      return null;
    }
    const deliveryAttemptId = randomUUID();
    tx.update(ref, {
      deliveryAttemptId,
      deliveryPhase: 'claimed',
      status: OUTBOX_STATUS_PROCESSING,
      leaseExpiresAt: Timestamp.fromMillis(Date.now() + PROCESSING_LEASE_MS),
      processingStartedAt: FieldValue.serverTimestamp(),
    });
    return { ...outbox, status: OUTBOX_STATUS_PROCESSING, deliveryAttemptId };
  });
}

function safeOutbox(
  outbox: Outbox,
): outbox is Outbox &
  Required<
    Pick<Outbox, 'type' | 'matchId' | 'messageId' | 'senderUid' | 'recipientUid' | 'idempotencyKey'>
  > {
  return (
    outbox.type === 'message_received' &&
    outbox.senderUid !== outbox.recipientUid &&
    [
      outbox.type,
      outbox.matchId,
      outbox.messageId,
      outbox.senderUid,
      outbox.recipientUid,
      outbox.idempotencyKey,
    ].every(
      (v) => typeof v === 'string' && v.length > 0 && !v.includes('/') && v !== '.' && v !== '..',
    )
  );
}

async function authorized(db: Firestore, tx: Transaction, row: Outbox) {
  return (
    safeOutbox(row) &&
    (await sourceAvailable(db, tx, row)) &&
    accepted(db, tx, row.senderUid, row.recipientUid)
  );
}

async function sourceAvailable(db: Firestore, tx: Transaction, row: Outbox) {
  if (!safeOutbox(row) || !(await accountsAvailable(db, tx, row.senderUid, row.recipientUid)))
    return false;
  const [match, message, outgoing, incoming] = await tx.getAll(
    db.doc('matches/' + row.matchId),
    db.doc('matches/' + row.matchId + '/messages/' + row.messageId),
    db.doc('blocks/' + row.senderUid + '_' + row.recipientUid),
    db.doc('blocks/' + row.recipientUid + '_' + row.senderUid),
  );
  const members = match.get('memberUids');
  return (
    Array.isArray(members) &&
    members.length === 2 &&
    members.includes(row.senderUid) &&
    members.includes(row.recipientUid) &&
    message.get('fromUid') === row.senderUid &&
    !outgoing.exists &&
    !incoming.exists
  );
}

async function updateForAttempt(
  ref: DocumentReference,
  attempt: Outbox,
  target: DocumentReference,
  data: UpdateData<DocumentData>,
  generation?: DeviceResult['generation'],
) {
  const db = ref.firestore;
  return db.runTransaction(async (tx) => {
    const current = await tx.get(ref);
    if (
      !current.exists ||
      current.get('deliveryAttemptId') !== attempt.deliveryAttemptId ||
      current.get('status') !== attempt.status ||
      (attempt.status === OUTBOX_STATUS_PROCESSING && !liveLease(current.get('leaseExpiresAt'))) ||
      (attempt.status === OUTBOX_STATUS_SENT &&
        (current.get('receiptStatus') !== 'checking' ||
          current.get('receiptAttemptId') !== attempt.receiptAttemptId ||
          !liveLease(current.get('receiptLeaseUntil'))))
    )
      return;
    if (safeOutbox(attempt) && !(await sourceAvailable(db, tx, attempt))) {
      if (attempt.status === OUTBOX_STATUS_PROCESSING) {
        tx.update(
          ref,
          stopDelivery(
            current.data() as Outbox,
            interruptedDelivery(attempt.status, current.get('deliveryPhase')).status,
            'account_unavailable',
            true,
          ),
        );
      } else if (attempt.status === OUTBOX_STATUS_SENT) {
        tx.update(ref, { receiptStatus: 'receipt_unknown' });
      }
      return;
    }
    if (safeOutbox(attempt) && !(await accepted(db, tx, attempt.senderUid, attempt.recipientUid))) {
      // Do not invalidate registrations. Wait for the matching outbox update
      // to retain accepted tickets, including mixed-device responses.
      if (!target.isEqual(ref)) return;
      if (attempt.status === OUTBOX_STATUS_SENT) {
        tx.update(ref, { receiptStatus: 'receipt_unknown' });
        return;
      }
      const row = current.data() as Outbox;
      if (row.deliveryPhase === 'dispatching' && Array.isArray(data.devices))
        row.devices = data.devices;
      tx.update(ref, stopDelivery(row, 'skipped', 'account_unavailable', true));
      return;
    }
    if (!target.isEqual(ref)) {
      const token = await tx.get(target);
      if (!generation || !matchesRegistration(token, generation)) return;
    }
    if (
      data.status === 'delivery_unknown' &&
      current.get('devices') &&
      target.isEqual(ref) &&
      !data.devices
    ) {
      tx.update(
        ref,
        stopDelivery(current.data() as Outbox, 'delivery_unknown', 'provider_acceptance_unknown'),
      );
    } else tx.update(target, data);
  });
}

export async function processOutboxById(
  db: Firestore,
  outboxId: string,
  provider: PushProvider | null = getPushProvider(),
  afterClaim?: () => Promise<void>,
): Promise<void> {
  if (!localRuntime()) return;
  const started = Date.now();
  const outbox = await claim(db, outboxId);
  if (!outbox) return;
  const ref = db.collection('notificationOutbox').doc(outboxId);
  await afterClaim?.();
  const update = (data: UpdateData<DocumentData>) => updateForAttempt(ref, outbox, ref, data);
  const terminal = (
    status: typeof OUTBOX_STATUS_SKIPPED | typeof OUTBOX_STATUS_PERMANENTLY_FAILED,
    reason: string,
  ) =>
    update({
      ...stopDelivery(outbox, status, reason),
      failedAt: status === OUTBOX_STATUS_PERMANENTLY_FAILED ? FieldValue.serverTimestamp() : null,
      leaseExpiresAt: null,
    });
  const attempt = (outbox.retryCount ?? 0) + 1;
  if (!safeOutbox(outbox)) return terminal(OUTBOX_STATUS_PERMANENTLY_FAILED, 'invalid_outbox');
  if (!provider) return terminal(OUTBOX_STATUS_PERMANENTLY_FAILED, 'provider_not_configured');
  if (attempt > MAX_PUSH_RETRIES)
    return terminal(OUTBOX_STATUS_PERMANENTLY_FAILED, 'retry_limit_exceeded');
  const tokenSnapshots = await db
    .collection(`users/${outbox.recipientUid}/pushTokens`)
    .where('enabled', '==', true)
    .limit(101)
    .get();
  if (tokenSnapshots.size > 100) return terminal(OUTBOX_STATUS_PERMANENTLY_FAILED, 'device_limit');
  const targets: PushTarget[] = tokenSnapshots.docs.flatMap((doc) => {
    if (
      outbox.devices &&
      !outbox.devices.some(
        (d) =>
          d.tokenId === doc.id &&
          d.state === 'retryable_failed' &&
          matchesRegistration(doc, d.generation),
      )
    )
      return [];
    const token = (doc.data() as PushToken).token;
    return typeof token === 'string' && isExpoPushToken(token) ? [{ token, tokenId: doc.id }] : [];
  });
  if (!targets.length) {
    if (outbox.devices?.length)
      return update(
        settledDevices(
          outbox.devices.map((d) =>
            d.state === 'retryable_failed' ? { ...d, state: 'skipped' } : d,
          ),
          'skipped',
        ),
      );
    return terminal(OUTBOX_STATUS_SKIPPED, 'no_enabled_tokens');
  }
  const payload = makeMessagePayload();
  try {
    const available = await db.runTransaction(async (tx) => {
      const current = await tx.get(ref);
      if (
        current.get('status') !== OUTBOX_STATUS_PROCESSING ||
        current.get('deliveryAttemptId') !== outbox.deliveryAttemptId ||
        current.get('deliveryPhase') !== 'claimed' ||
        !liveLease(current.get('leaseExpiresAt'))
      )
        return false;
      if (!(await authorized(db, tx, outbox))) {
        tx.update(
          ref,
          stopDelivery(current.data() as Outbox, 'skipped', 'account_unavailable', true),
        );
        return false;
      }
      const currentTokens = await tx.getAll(
        ...targets.map((t) => db.doc('users/' + outbox.recipientUid + '/pushTokens/' + t.tokenId)),
      );
      const conflicting = await Promise.all(
        targets.map((t) =>
          tx.get(db.collectionGroup('pushTokens').where('token', '==', t.token).limit(2)),
        ),
      );
      if (
        conflicting.some((page) => page.size !== 1) ||
        currentTokens.some(
          (t) =>
            !matchesRegistration(
              t,
              registrationGeneration(tokenSnapshots.docs.find((d) => d.id === t.id)!),
            ) || t.get('token') !== targets.find((target) => target.tokenId === t.id)?.token,
        )
      ) {
        tx.update(ref, {
          ...settledDevices(
            (outbox.devices ?? []).map((d) =>
              d.state === 'retryable_failed' ? { ...d, state: 'skipped' } : d,
            ),
            'skipped',
          ),
          terminalReason: 'registration_changed',
        });
        return false;
      }
      const retained = (outbox.devices ?? []).filter(
        (d) => !targets.some((t) => t.tokenId === d.tokenId),
      );
      const reservations = targets.map((t) => ({
        tokenId: t.tokenId,
        generation: registrationGeneration(tokenSnapshots.docs.find((d) => d.id === t.tokenId)!),
        state: 'dispatching',
        attempt,
        attemptId: outbox.deliveryAttemptId!,
      }));
      tx.update(ref, { deliveryPhase: 'dispatching', devices: [...retained, ...reservations] });
      return true;
    });
    if (!available) return;
    const received = await provider.sendPushBatch(targets, payload).catch(() => []);

    const results = targets.map((target) => {
      const matches = received.filter(
        (r) => r.target?.tokenId === target.tokenId && r.target.token === target.token,
      );
      if (matches.length === 1) {
        const result = matches[0];
        if (
          (!result.ok && !result.ticketId) ||
          (result.ok &&
            typeof result.ticketId === 'string' &&
            result.ticketId.trim() &&
            received.filter((r) => r.ticketId === result.ticketId).length === 1)
        )
          return result;
      }
      return {
        target,
        ok: false,
        retryable: false,
        permanent: false,
        invalidToken: false,
        ticketId: undefined,
        code: 'acceptance_unknown',
      };
    });
    const devices: DeviceResult[] = [
      ...(outbox.devices ?? [])
        .filter((d) => !targets.some((t) => t.tokenId === d.tokenId))
        .map((d) => (d.state === 'retryable_failed' ? { ...d, state: 'skipped' } : d)),
      ...results.map((r) => ({
        tokenId: r.target.tokenId,
        generation: registrationGeneration(
          tokenSnapshots.docs.find((d) => d.id === r.target.tokenId)!,
        ),
        attempt,
        attemptId: outbox.deliveryAttemptId!,
        state: r.ok
          ? 'accepted'
          : r.retryable && attempt < MAX_PUSH_RETRIES
            ? 'retryable_failed'
            : r.permanent || r.retryable
              ? 'permanently_failed'
              : 'delivery_unknown',
        ...(r.ticketId ? { ticketId: r.ticketId } : {}),
      })),
    ];
    const invalid = results.filter((result) => result.invalidToken);
    await Promise.all(
      invalid.map((result) =>
        updateForAttempt(
          ref,
          outbox,
          db.doc(`users/${outbox.recipientUid}/pushTokens/${result.target.tokenId}`),
          {
            enabled: false,
            invalidatedAt: FieldValue.serverTimestamp(),
            invalidReason: 'DeviceNotRegistered',
          },
          registrationGeneration(tokenSnapshots.docs.find((d) => d.id === result.target.tokenId)!),
        ),
      ),
    );
    const tickets = devices.flatMap((result) => (result.ticketId ? [result.ticketId] : []));
    const retryable = results.some((result) => result.retryable);
    const allPermanent = results.every((result) => result.permanent);
    if (retryable && attempt < MAX_PUSH_RETRIES) {
      await update({
        ...settledDevices(devices, 'retryable_failed'),
        receiptStatus: 'awaiting_delivery_settlement',
        status: OUTBOX_STATUS_RETRYABLE_FAILED,
        retryCount: attempt,
        nextAttemptAt: Timestamp.fromMillis(Date.now() + retryDelayMs(attempt)),
        leaseExpiresAt: null,
      });
    } else if (tickets.length > 0) {
      await update({
        ...settledDevices(devices, 'sent'),
        deliveryProvider: provider.name,
        sentAt: FieldValue.serverTimestamp(),
        leaseExpiresAt: null,
      });
    } else {
      await update({
        ...settledDevices(devices, OUTBOX_STATUS_PERMANENTLY_FAILED),
        status: devices.some((d) => d.state === 'delivery_unknown')
          ? 'delivery_unknown'
          : OUTBOX_STATUS_PERMANENTLY_FAILED,
        leaseExpiresAt: null,
        terminalReason: allPermanent ? 'provider_permanent_failure' : 'retry_limit_or_unknown',
      });
    }
    logger.info('push_outbox_processed', {
      correlation: tokenFingerprint(outboxId),
      notificationType: outbox.type,
      attempt,
      provider: provider.name,
      normalizedResult: devices.some((d) => d.state === 'retryable_failed')
        ? 'retryable_failed'
        : devices.some((d) => d.state === 'delivery_unknown')
          ? 'delivery_unknown'
          : tickets.length
            ? 'ticketed'
            : 'permanently_failed',
      durationMs: Date.now() - started,
    });
  } catch {
    await update({
      status: 'delivery_unknown',
      terminalReason: 'provider_acceptance_unknown',
      leaseExpiresAt: null,
    });
    logger.warn('push_outbox_transport_failure', {
      correlation: tokenFingerprint(outboxId),
      notificationType: outbox.type,
      attempt,
      provider: provider.name,
      retryable: false,
      durationMs: Date.now() - started,
    });
  }
}

export async function processReceipts(
  db: Firestore,
  provider: PushProvider | null = getPushProvider(),
  deadline = Date.now() + 40_000,
): Promise<void> {
  if (!localRuntime()) return;
  if (!provider) return;
  const queue = db.collection('notificationOutbox').where('status', '==', OUTBOX_STATUS_SENT);
  const now = Timestamp.now();
  const queries = [
    queue
      .where('receiptStatus', '==', 'pending')
      .where('nextReceiptAttemptAt', '<=', now)
      .orderBy('nextReceiptAttemptAt')
      .limit(48),
    queue
      .where('receiptStatus', '==', 'retryable_failed')
      .where('nextReceiptAttemptAt', '<=', now)
      .orderBy('nextReceiptAttemptAt')
      .limit(32),
    queue
      .where('receiptStatus', '==', 'checking')
      .where('receiptLeaseUntil', '<=', now)
      .orderBy('receiptLeaseUntil')
      .limit(20),
  ];
  // Each bounded query has its own worker so a slow receipt cannot starve another status.
  await Promise.all(
    queries.map(async (query) => {
      const page = await query.get().catch(() => {
        logger.warn('receipt_query_failed');
        return null;
      });
      for (const document of page?.docs ?? []) {
        if (Date.now() >= deadline) break;
        try {
          const outbox = document.data() as Outbox;
          outbox.receiptAttemptId = randomUUID();
          const checkable = await db.runTransaction(async (tx) => {
            const current = await tx.get(document.ref);
            if (!current.updateTime?.isEqual(document.updateTime)) return false;
            if (
              !Array.isArray(outbox.ticketIds) ||
              !Number.isSafeInteger(outbox.receiptCheckCount ?? 0) ||
              (outbox.receiptCheckCount ?? 0) < 0 ||
              (current.get('nextReceiptAttemptAt') != null &&
                !(current.get('nextReceiptAttemptAt') instanceof Timestamp))
            ) {
              tx.update(document.ref, { receiptStatus: 'receipt_unknown' });
              return false;
            }
            if (
              current.get('receiptStatus') === 'pending' &&
              current.get('nextReceiptAttemptAt')?.toMillis() > Date.now()
            ) {
              tx.update(document.ref, { receiptStatus: 'retryable_failed' });
              return false;
            }
            if (
              current.get('nextReceiptAttemptAt')?.toMillis() > Date.now() ||
              (current.get('receiptStatus') === 'checking' &&
                current.get('receiptLeaseUntil')?.toMillis() > Date.now())
            )
              return false;
            if (
              document.id === outbox.idempotencyKey &&
              document.id ===
                [outbox.type, outbox.matchId, outbox.messageId, outbox.recipientUid].join(':') &&
              (await authorized(db, tx, outbox))
            ) {
              tx.update(document.ref, {
                receiptStatus: 'checking',
                receiptAttemptId: outbox.receiptAttemptId,
                receiptLeaseUntil: Timestamp.fromMillis(Date.now() + PROCESSING_LEASE_MS),
                receiptCheckCount: (outbox.receiptCheckCount ?? 0) + 1,
              });
              return true;
            }
            tx.update(document.ref, { receiptStatus: 'receipt_unknown' });
            return false;
          });
          if (!checkable) continue;
          const previous = new Map(Object.entries(outbox.receiptResults ?? {}));
          const ticketIds = (outbox.ticketIds ?? []).filter((id) => !previous.has(id));
          if (
            ticketIds.length === 0 ||
            ticketIds.length > 100 ||
            new Set(ticketIds).size !== ticketIds.length ||
            ticketIds.some((id) => typeof id !== 'string' || !id.trim())
          ) {
            await updateForAttempt(document.ref, outbox, document.ref, {
              receiptStatus: 'receipt_unknown',
            });
            continue;
          }
          if (
            document.get('sentAt') instanceof Timestamp &&
            document.get('sentAt').toMillis() + 24 * 3600_000 <= Date.now()
          ) {
            await updateForAttempt(document.ref, outbox, document.ref, {
              receiptStatus: 'receipt_expired',
            });
            continue;
          }
          const checks = (outbox.receiptCheckCount ?? 0) + 1;
          if (checks > MAX_RECEIPT_CHECKS) {
            await updateForAttempt(document.ref, outbox, document.ref, {
              receiptStatus: 'exhausted',
              receiptCheckCount: checks,
            });
            continue;
          }
          try {
            const receipts = await provider.getReceipts(ticketIds);
            const matched = ticketIds.flatMap((id) => {
              const values = receipts.filter((r) => r.ticketId === id);
              return values.length === 1 ? values : [];
            });
            for (const result of matched) {
              if (result.ok || result.permanent)
                previous.set(result.ticketId, result.ok ? 'confirmed' : 'permanently_failed');
            }
            const invalid = matched.filter((r) => r.invalidToken);
            if (invalid.length > 0 && outbox.recipientUid) {
              const ticketTokenIds = (document.data().ticketTokenIds ?? {}) as Record<
                string,
                string
              >;
              await Promise.all(
                invalid.flatMap((receipt) => {
                  const tokenId = ticketTokenIds[receipt.ticketId];
                  return tokenId
                    ? [
                        updateForAttempt(
                          document.ref,
                          outbox,
                          db.doc(`users/${outbox.recipientUid}/pushTokens/${tokenId}`),
                          {
                            enabled: false,
                            invalidatedAt: FieldValue.serverTimestamp(),
                            invalidReason: 'DeviceNotRegistered',
                          },
                          outbox.devices?.find(
                            (d) => d.ticketId === receipt.ticketId && d.tokenId === tokenId,
                          )?.generation,
                        ),
                      ]
                    : [];
                }),
              );
            }
            const pending = ticketIds.some((id) => !previous.has(id));
            await updateForAttempt(document.ref, outbox, document.ref, {
              receiptStatus: pending
                ? checks >= MAX_RECEIPT_CHECKS
                  ? 'exhausted'
                  : 'retryable_failed'
                : [...previous.values()].includes('permanently_failed')
                  ? 'permanently_failed'
                  : 'confirmed',
              receiptResults: Object.fromEntries(previous),
              receiptCheckCount: checks,
              receiptCheckedAt: FieldValue.serverTimestamp(),
              nextReceiptAttemptAt: pending
                ? Timestamp.fromMillis(Date.now() + retryDelayMs(checks))
                : null,
            });
          } catch {
            await updateForAttempt(document.ref, outbox, document.ref, {
              receiptCheckCount: checks,
              receiptStatus: checks >= MAX_RECEIPT_CHECKS ? 'exhausted' : 'retryable_failed',
              nextReceiptAttemptAt: Timestamp.fromMillis(Date.now() + retryDelayMs(checks)),
            });
          }
        } catch {
          logger.warn('receipt_processing_failed', { correlation: tokenFingerprint(document.id) });
        }
      }
    }),
  );
}

export const deliverNotificationOutbox = onDocumentCreated(
  'notificationOutbox/{outboxId}',
  async (event) => {
    await processOutboxById(event.data!.ref.firestore, event.params.outboxId);
  },
);

async function inspectLegacyQueue(db: Firestore) {
  const ref = db.doc('pushMaintenance/queueCursor');
  await db.runTransaction(async (tx) => {
    const cursor = (await tx.get(ref)).get('id');
    const ordered = db.collection('notificationOutbox').orderBy(FieldPath.documentId());
    const page = await tx.get(
      (typeof cursor === 'string' ? ordered.startAfter(cursor) : ordered).limit(24),
    );
    for (const doc of page.docs) {
      const row = doc.data();
      if (
        row.status === 'sent' &&
        row.receiptStatus === 'checking' &&
        !(row.receiptLeaseUntil instanceof Timestamp)
      )
        tx.update(doc.ref, { receiptStatus: 'receipt_unknown' });
      if (row.status === 'processing' && !(row.leaseExpiresAt instanceof Timestamp))
        tx.update(doc.ref, expiredReservation(row));
      if (
        ['pending', 'retryable_failed'].includes(row.status) &&
        !(row.nextAttemptAt instanceof Timestamp)
      )
        tx.update(
          doc.ref,
          row.nextAttemptAt == null
            ? { nextAttemptAt: Timestamp.fromMillis(0) }
            : { status: 'permanently_failed', terminalReason: 'invalid_retry' },
        );
      if (
        row.status === 'sent' &&
        ['pending', 'retryable_failed'].includes(row.receiptStatus) &&
        !(row.nextReceiptAttemptAt instanceof Timestamp)
      )
        tx.update(doc.ref, { nextReceiptAttemptAt: Timestamp.fromMillis(0) });
    }
    tx.set(ref, { id: page.size === 24 ? page.docs.at(-1)!.id : null });
  });
}

export async function processDuePush(db: Firestore, provider = getPushProvider()) {
  if (!localRuntime() || !provider) return;
  const queue = db.collection('notificationOutbox');
  const deadline = Date.now() + 40_000;
  async function consume(statuses: string[], field: string) {
    const query = queue
      .where('status', 'in', [...statuses])
      .where(field, '<=', Timestamp.now())
      .orderBy(field);
    let cursor;
    for (let page = 0; page < 4 && Date.now() < deadline; page++) {
      const due = await (cursor ? query.startAfter(cursor) : query).limit(25).get();
      for (let i = 0; i < due.size && Date.now() < deadline; i += 2) {
        const result = await Promise.allSettled(
          due.docs.slice(i, i + 2).map((doc) => processOutboxById(db, doc.id, provider)),
        );
        if (result.some((r) => r.status === 'rejected')) logger.warn('push_worker_error');
      }
      if (due.size < 25) break;
      cursor = due.docs.at(-1);
    }
  }
  await Promise.all([
    inspectLegacyQueue(db),
    consume(['processing'], 'leaseExpiresAt'),
    consume(['pending', OUTBOX_STATUS_RETRYABLE_FAILED], 'nextAttemptAt'),
    processReceipts(db, provider, deadline),
  ]);
}

export const retryNotificationOutbox = onSchedule('every 5 minutes', async () => {
  if (!localRuntime()) return;
  await processDuePush((await import('firebase-admin/firestore')).getFirestore());
});
