import { accept, accepted } from './policy';
import { createHash } from 'node:crypto';
import {
  FieldValue,
  Timestamp,
  getFirestore,
  type Transaction,
  type Firestore,
} from 'firebase-admin/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { verifiedCaller } from './verifiedCaller';
import { localRuntime } from './config/isolation';
import { accountsAvailable, intakeAvailable } from './accountAccess';
import { effectiveAction } from './moderationPolicy';

export type Input = Record<string, unknown>;
export function requireValid(
  ok: unknown,
  code:
    | 'invalid-argument'
    | 'permission-denied'
    | 'failed-precondition'
    | 'already-exists' = 'invalid-argument',
): asserts ok {
  if (!ok) throw new HttpsError(code, 'Operation unavailable.');
}
export function fields(input: Input, names: string[]) {
  requireValid(
    input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.keys(input).every((k) => names.includes(k)),
  );
}
export function id(value: unknown) {
  requireValid(
    typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value) && !/^__.*__$/.test(value),
  );
  return value;
}
export function digest(...args: unknown[]) {
  return createHash('sha256').update(JSON.stringify(args)).digest('hex');
}
const hour = 3600000;
const limits = {
  connect: [
    [hour, 30],
    [24 * hour, 100],
  ],
  message: [
    [60000, 20],
    [hour, 200],
  ],
  report: [
    [hour, 5],
    [hour * 24, 15],
  ],
};
export async function consume(
  db: Firestore,
  tx: Transaction,
  uid: string,
  kind: keyof typeof limits,
  now = Date.now(),
) {
  const ref = db.doc('usageLimits/' + digest(uid, kind));
  const snap = await tx.get(ref);
  const times: unknown = snap.exists ? snap.get('times') : [];
  const windows = limits[kind];
  const capacity = windows[1][1];
  requireValid(
    Array.isArray(times) &&
      times.length <= capacity &&
      times.every(
        (t, i) => Number.isSafeInteger(t) && t >= 0 && t <= now && (!i || times[i - 1] <= t),
      ),
    'failed-precondition',
  );
  const kept = times.filter((t) => t > now - windows[1][0]);
  let retryAt = 0;
  for (const [duration, max] of windows) {
    const oldest = kept[kept.length - max];
    if (oldest + duration > now) retryAt = Math.max(retryAt, oldest + duration);
  }
  if (retryAt) throw new HttpsError('resource-exhausted', 'Limit reached.', { retryAt, kind });
  tx.set(ref, { uid, kind, times: [...kept, now] });
}
async function submit(db: Firestore, tx: Transaction, uid: string, d: Input) {
  fields(d, ['kind', 'operationId', 'target', 'reason', 'details', 'matchId', 'messageId']);
  const target = id(d.target),
    op = id(d.operationId);
  requireValid(
    target !== uid &&
      target.length <= 128 &&
      typeof d.reason === 'string' &&
      ['spam', 'harassment', 'inappropriate_content', 'fake_profile', 'other'].includes(d.reason),
  );
  requireValid(
    d.details === undefined || (typeof d.details === 'string' && d.details.length <= 2000),
  );
  const details = typeof d.details === 'string' ? d.details.trim() : '';
  const match = d.matchId === undefined ? null : id(d.matchId);
  const message = d.messageId === undefined ? null : id(d.messageId);
  requireValid(!message || match);
  const ref = db.doc('reports/' + digest(uid, op));
  const fingerprint = digest(target, d.reason, details, match, message);
  const old = await tx.get(ref);
  if (old.exists) {
    requireValid(old.get('fingerprint') === fingerprint, 'already-exists');
    return { caseId: ref.id };
  }
  let verified = false;
  let versions = {};
  if (match) {
    const conversation = await tx.get(db.doc('matches/' + match));
    const members = conversation.get('memberUids');
    requireValid(
      Array.isArray(members) &&
        members.length === 2 &&
        members.includes(uid) &&
        members.includes(target),
      'permission-denied',
    );
    if (message) {
      const evidence = await tx.get(conversation.ref.collection('messages').doc(message));
      versions = { matchCreated: conversation.createTime, messageVersion: evidence.updateTime };
      requireValid(evidence.get('fromUid') === target, 'permission-denied');
      verified = true;
    }
  } else {
    const profile = await tx.get(db.doc('profiles/' + target));
    requireValid(
      profile.exists && profile.get('uid') === target && profile.get('isDiscoverable') === true,
      'permission-denied',
    );
    verified = true;
  }
  await consume(db, tx, uid, 'report');
  const createdAt = FieldValue.serverTimestamp();
  tx.create(ref, {
    reporterUid: uid,
    reportedUid: target,
    reason: d.reason,
    details,
    createdAt,
    fingerprint,
    evidence: {
      match,
      message,
      verified,
      ...versions,
      source: match ? 'matches' : 'profiles',
      capturedAt: createdAt,
    },
  });
  tx.create(db.doc('reportReviews/' + ref.id), {
    createdAt,
    state: 'submitted',
    version: 0,
    target,
    reporter: uid,
    assignee: null,
  });
  return { caseId: ref.id };
}
export async function safetyOperation(db: Firestore, uid: string, d: Input) {
  return db.runTransaction(async (tx) => {
    requireValid(await intakeAvailable(db, tx, uid), 'permission-denied');
    if (d.kind === 'acceptPolicy') {
      fields(d, ['kind', 'version', 'hash', 'adult', 'agree']);
      return accept(db, tx, uid, d);
    }
    if (d.kind === 'report') return submit(db, tx, uid, d);
    if (d.kind === 'access' || d.kind === 'summary' || d.kind === 'appeal') {
      const status = (await tx.get(db.doc('userModerationStatus/' + uid))).data();
      const action = effectiveAction(status, uid);
      if (d.kind === 'access' || d.kind === 'summary') {
        fields(d, ['kind']);
        return {
          ...(d.kind === 'access' ? { accepted: await accepted(db, tx, uid) } : {}),
          action,
          generation: status?.generation ?? 0,
          until: status?.until instanceof Timestamp ? status.until.toMillis() : null,
        };
      }
      fields(d, ['kind', 'generation', 'operationId', 'text']);
      requireValid(
        typeof d.text === 'string' &&
          d.text.trim() &&
          d.text.length <= 2000 &&
          Number.isSafeInteger(d.generation),
      );
      const op = digest(uid, id(d.operationId));
      const ref = db.doc('moderationAppeals/' + digest(uid, d.generation));
      const prior = await tx.get(ref);
      if (prior.exists) {
        requireValid(
          prior.get('op') === op && prior.get('text') === d.text.trim(),
          'already-exists',
        );
        return { caseId: ref.id };
      }
      requireValid(
        status && status.generation === d.generation && !['none', 'invalid'].includes(action),
        'failed-precondition',
      );
      tx.create(ref, {
        op,
        target: uid,
        original: status.decider,
        origin: status.origin ?? null,
        reportId: status.caseId,
        generation: d.generation,
        text: d.text.trim(),
        state: 'submitted',
        version: 0,
        createdAt: FieldValue.serverTimestamp(),
      });
      return { caseId: ref.id };
    }
    requireValid(await accepted(db, tx, uid), 'permission-denied');
    const swipe = d.kind === 'swipe';
    requireValid(swipe || d.kind === 'message');
    fields(d, swipe ? ['kind', 'target', 'action'] : ['kind', 'matchId', 'messageId', 'text']);
    const match = swipe ? null : await tx.get(db.doc('matches/' + id(d.matchId)));
    const members = match?.get('memberUids');
    requireValid(
      swipe || (Array.isArray(members) && members.length === 2 && members.includes(uid)),
      'permission-denied',
    );
    const target = id(swipe ? d.target : members.find((u: string) => u !== uid));
    requireValid(
      target !== uid &&
        target.length <= 128 &&
        ![
          'mock-current-user',
          'mock-haruka',
          'mock-oliver',
          'mock-jiwoo',
          'mock-lucia',
          'mock-camille',
        ].includes(target),
    );
    requireValid(await accountsAvailable(db, tx, uid, target), 'permission-denied');
    const blocks = await tx.getAll(
      db.doc('blocks/' + uid + '_' + target),
      db.doc('blocks/' + target + '_' + uid),
    );
    requireValid(!blocks.some((b) => b.exists), 'permission-denied');
    requireValid(await accepted(db, tx, target), 'permission-denied');
    const time = FieldValue.serverTimestamp();
    if (!match) {
      requireValid(d.action === 'connect' || d.action === 'skip');
      const ref = db.doc('swipes/' + uid + '_' + target);
      const prior = await tx.get(ref);
      if (prior.exists) {
        requireValid(
          prior.get('fromUid') === uid &&
            prior.get('toUid') === target &&
            prior.get('action') === d.action,
          'already-exists',
        );
        return true;
      }
      if (d.action === 'connect') await consume(db, tx, uid, 'connect');
      tx.create(ref, { fromUid: uid, toUid: target, action: d.action, createdAt: time });
    } else {
      const ref = match.ref.collection('messages').doc(id(d.messageId));
      requireValid(typeof d.text === 'string' && d.text.trim() && d.text.length <= 2000);
      const text = d.text.trim();
      const prior = await tx.get(ref);
      if (prior.exists) {
        requireValid(prior.get('fromUid') === uid && prior.get('text') === text, 'already-exists');
        return true;
      }
      await consume(db, tx, uid, 'message');
      tx.create(ref, { fromUid: uid, text, sentAt: time });
      tx.update(match.ref, {
        lastMessage: text,
        lastMessageId: ref.id,
        lastSentAt: time,
        updatedAt: time,
      });
    }
    return true;
  });
}
export const safety = onCall(async (request) => {
  requireValid(localRuntime(), 'permission-denied');
  const { uid } = await verifiedCaller(request);
  fields(request.data, [
    'actor',
    'version',
    'hash',
    'adult',
    'agree',
    'kind',
    'target',
    'action',
    'matchId',
    'messageId',
    'text',
    'reason',
    'details',
    'operationId',
    'generation',
  ]);
  const { actor, ...input } = request.data;
  requireValid(actor === uid, 'permission-denied');
  return safetyOperation(getFirestore(), uid, input);
});
