export const MODERATION_ACTION_NO_ACTION = 'no_action' as const;
export const MODERATION_ACTION_WARN = 'warn' as const;
export const MODERATION_ACTION_SHADOW_LIMIT = 'shadow_limit' as const;
export const MODERATION_ACTION_SUSPEND = 'suspend' as const;
export const MODERATION_ACTION_BAN = 'ban' as const;

export type ModerationAction =
  | typeof MODERATION_ACTION_NO_ACTION
  | 'restrict'
  | typeof MODERATION_ACTION_WARN
  | typeof MODERATION_ACTION_SHADOW_LIMIT
  | typeof MODERATION_ACTION_SUSPEND
  | typeof MODERATION_ACTION_BAN;

export const REPORTS_COLLECTION = 'reports' as const;
export const REPORT_REVIEWS_COLLECTION = 'reportReviews' as const;
export const USER_MODERATION_STATUS_COLLECTION = 'userModerationStatus' as const;

import {
  FieldPath,
  FieldValue,
  Timestamp,
  getFirestore,
  type Firestore,
} from 'firebase-admin/firestore';
import { onCall } from 'firebase-functions/v2/https';
import { localRuntime } from './config/isolation';
import { verifiedCaller } from './verifiedCaller';
import { accountsAvailable } from './accountAccess';
import { effectiveAction } from './moderationPolicy';
import { digest, fields, id, requireValid, type Input } from './safety';

export const MODERATION_ACTION_RESTRICT = 'restrict';
const rank = ['none', 'warn', 'restrict', 'suspend', 'ban'];
export async function review(db: Firestore, uid: string, authTime: number, d: Input) {
  fields(d, [
    'operationId',
    'kind',
    'caseId',
    'version',
    'generation',
    'action',
    'reason',
    'durationMinutes',
    'cursor',
    'assignee',
    'proposalId',
  ]);
  const kind = id(d.kind);
  if (d.action !== undefined)
    requireValid(
      typeof d.action === 'string' &&
        ['no_action', 'warn', 'restrict', 'suspend'].includes(d.action),
    );
  if (d.reason !== undefined)
    requireValid(
      [
        'spam',
        'harassment',
        'inappropriate_content',
        'fake_profile',
        'other',
        'appeal',
        'error',
      ].includes(String(d.reason)),
    );
  const op = digest(uid, id(d.operationId));
  const fingerprint = digest(
    Object.keys(d)
      .sort()
      .map((key) => [key, d[key]]),
  );
  return db.runTransaction(async (tx) => {
    const now = Date.now();
    const admin = await tx.get(db.doc('moderationRoles/' + uid));
    const role = admin.get('role');
    requireValid(
      admin.get('active') === true &&
        ['reviewer', 'supervisor', 'auditor'].includes(role) &&
        Number.isSafeInteger(authTime) &&
        authTime > 0 &&
        authTime * 1000 <= now &&
        Number.isSafeInteger(admin.get('since')) &&
        admin.get('since') >= 0 &&
        authTime >= admin.get('since') &&
        (await accountsAvailable(db, tx, uid)),
      'permission-denied',
    );
    const audit = db.doc('moderationAudit/' + op);
    const old = await tx.get(audit);
    const list = ['list', 'appeals', 'audit'].includes(kind);
    const read = kind === 'evidenceView' || list || kind === 'view' || kind === 'appealView';
    const appeal = ['appealView', 'uphold', 'overturn', 'appeals'].includes(kind);
    const supervisor = role === 'supervisor';
    requireValid(
      kind === 'audit' ? role === 'auditor' : role !== 'auditor' && (!appeal || supervisor),
      'permission-denied',
    );
    if (!read) requireValid(now - authTime * 1000 <= 300000, 'permission-denied');
    if (old.exists) {
      requireValid(
        !read && old.get('fingerprint') === fingerprint && old.get('role') === role,
        'already-exists',
      );
      return old.get('result');
    }
    const createdAt = FieldValue.serverTimestamp();
    const record = { uid, role, kind, createdAt, fingerprint };
    if (list) {
      let query = db
        .collection(
          kind === 'audit' ? 'moderationAudit' : appeal ? 'moderationAppeals' : 'reportReviews',
        )
        .where('createdAt', '>=', Timestamp.fromMillis(0))
        .where('createdAt', '<=', Timestamp.fromMillis(253402300799999))
        .orderBy('createdAt', 'desc')
        .orderBy(FieldPath.documentId(), 'desc');
      if (d.cursor) {
        const c = d.cursor as Input;
        requireValid(Number.isSafeInteger(c.seconds) && Number.isSafeInteger(c.nanos));
        query = query.startAfter(new Timestamp(Number(c.seconds), Number(c.nanos)), id(c.id));
      }
      const page = await tx.get(query.limit(50));
      const rows = page.docs.flatMap((doc) => {
        const v = doc.data();
        if (
          !(v.createdAt instanceof Timestamp) ||
          typeof (kind === 'audit' ? v.kind : v.state) !== 'string'
        )
          return [];
        return [
          {
            id: doc.id,
            state: v.state ?? null,
            version: v.version ?? null,
            kind: v.kind ?? null,
            ...(kind === 'audit'
              ? { actor: v.uid, role: v.role, reason: v.reason ?? null, result: v.result }
              : {}),
            caseId: v.caseId ?? null,
            generation: v.generation ?? null,
          },
        ];
      });
      const tail = page.docs.at(-1);
      const time = tail?.get('createdAt');
      tx.create(audit, { ...record, result: 'listed' });
      return {
        rows,
        cursor:
          page.size === 50 && time instanceof Timestamp
            ? { seconds: time.seconds, nanos: time.nanoseconds, id: tail!.id }
            : null,
      };
    }
    const caseId = id(d.caseId);
    const ref = db.doc((appeal ? 'moderationAppeals/' : 'reportReviews/') + caseId);
    const item = (await tx.get(ref)).data();
    requireValid(
      item && item.target !== uid && item.reporter !== uid && item.original !== uid,
      'permission-denied',
    );
    if (appeal) {
      const original = await tx.get(db.doc('reports/' + id(item.reportId)));
      requireValid(
        original.exists &&
          original.get('reporterUid') !== uid &&
          original.get('reportedUid') === item.target,
        'permission-denied',
      );
    }
    const target = id(item.target);
    const stateRef = db.doc('userModerationStatus/' + target);
    const current = (await tx.get(stateRef)).data();
    const action = effectiveAction(current, target, now);
    const generation = current?.generation ?? 0;
    if (appeal || kind === 'revoke') {
      if (!read) requireValid(d.generation === generation, 'failed-precondition');
      const origin = current?.origin;
      requireValid(
        supervisor &&
          current &&
          origin &&
          origin.caseId === current.caseId &&
          origin.caseId === (appeal ? item.reportId : caseId) &&
          origin.generation === generation &&
          origin.action === action &&
          origin.decider === current.decider &&
          typeof origin.decider === 'string' &&
          origin.decider &&
          uid !== origin.decider &&
          uid !== origin.proposer &&
          uid !== origin.approver &&
          (action !== 'ban' ||
            (origin.approver === origin.decider &&
              typeof origin.proposer === 'string' &&
              origin.proposer &&
              origin.proposer !== origin.approver &&
              origin.proposalId)) &&
          (!appeal ||
            (item.generation === generation &&
              item.original === origin.decider &&
              item.origin?.proposalId === origin.proposalId &&
              item.origin?.decider === origin.decider &&
              item.origin?.proposer === origin.proposer)),
        'permission-denied',
      );
    }
    if (kind === 'evidenceView') {
      const report = (await tx.get(db.doc('reports/' + caseId))).data();
      requireValid(
        report &&
          report.reporterUid === item.reporter &&
          report.reportedUid === target &&
          item.reporter !== target,
        'permission-denied',
      );
      const e = report.evidence;
      async function lookup() {
        if (
          !e?.verified ||
          !e.message ||
          !e.match ||
          e.source !== 'matches' ||
          !(e.matchCreated instanceof Timestamp) ||
          !(e.messageVersion instanceof Timestamp)
        )
          return { status: 'insufficient_evidence' };
        try {
          const match = await tx.get(db.doc('matches/' + id(e.match)));
          if (!match.exists) return { status: 'missing' };
          const members = match.get('memberUids');
          if (
            !match.createTime?.isEqual(e.matchCreated) ||
            !Array.isArray(members) ||
            members.length !== 2 ||
            !members.includes(target) ||
            !members.includes(report?.reporterUid)
          )
            return { status: 'identity_mismatch' };
          const message = await tx.get(match.ref.collection('messages').doc(id(e.message)));
          if (!message.exists) return { status: 'missing' };
          const text = message.get('text');
          if (
            !message.updateTime?.isEqual(e.messageVersion) ||
            message.get('fromUid') !== target ||
            typeof text !== 'string' ||
            text.length > 2000
          )
            return { status: 'identity_mismatch' };
          return { status: 'available', text };
        } catch {
          return { status: 'read_failed' };
        }
      }
      const response = await lookup();
      tx.create(audit, { ...record, caseId, target, generation, result: response.status });
      return response;
    }
    if (read) {
      const report = appeal ? null : (await tx.get(db.doc('reports/' + caseId))).data();
      tx.create(audit, { ...record, caseId, target, generation, result: 'viewed' });
      return { item, report: report ?? null, generation, action };
    }
    requireValid(
      item.version === d.version && Number.isSafeInteger(d.version) && action !== 'invalid',
      'failed-precondition',
    );
    const version = item.version + 1;
    let state: string;
    let next = generation;
    let assignee = item.assignee ?? uid;
    const reason = d.reason === undefined ? 'assignment' : id(d.reason);
    let proposal = item.proposal ?? null;
    if (['approve', 'propose', 'cancelProposal'].includes(kind))
      requireValid(d.action === undefined && d.durationMinutes === undefined);
    if (kind === 'cancelProposal') {
      requireValid(
        supervisor &&
          item.state === 'proposed' &&
          (proposal ? proposal.id === id(d.proposalId) : d.proposalId === undefined),
        'permission-denied',
      );
      tx.update(ref, {
        proposal: FieldValue.delete(),
        proposer: FieldValue.delete(),
        proposalGeneration: FieldValue.delete(),
      });
      assignee = uid;
      state = 'under_review';
    } else if (kind === 'claim' || kind === 'assign') {
      requireValid(
        kind === 'claim' ? item.state === 'submitted' : supervisor && item.state === 'under_review',
        'failed-precondition',
      );
      assignee = kind === 'claim' ? uid : id(d.assignee);
      if (assignee !== uid) {
        const other = await tx.get(db.doc('moderationRoles/' + assignee));
        requireValid(
          other.get('active') &&
            other.get('role') === 'reviewer' &&
            assignee !== target &&
            assignee !== item.reporter,
          'permission-denied',
        );
      }
      state = 'under_review';
    } else {
      requireValid(generation === d.generation && d.reason !== undefined, 'failed-precondition');
      if (appeal || kind === 'revoke') {
        requireValid(
          supervisor &&
            current &&
            current.decider !== uid &&
            current.caseId === (appeal ? item.reportId : caseId) &&
            action !== 'none' &&
            (!appeal || (item.state === 'submitted' && item.generation === generation)),
          'permission-denied',
        );
        state = kind === 'uphold' ? 'upheld' : 'overturned';
        if (kind !== 'uphold')
          tx.update(stateRef, {
            revoked: true,
            generation: ++next,
            revokedBy: uid,
            revokedAt: createdAt,
          });
      } else if (kind === 'propose') {
        requireValid(
          role === 'reviewer' && item.assignee === uid && item.state === 'under_review',
          'permission-denied',
        );
        state = 'proposed';
        proposal = {
          caseId,
          target,
          id: op,
          version: item.version,
          generation,
          proposer: uid,
          action: 'ban',
          reason,
          createdAt,
          roleVersion: admin.updateTime,
        };
        tx.update(ref, { proposal });
      } else {
        const ban = kind === 'approve';
        if (ban) {
          requireValid(
            supervisor &&
              proposal &&
              proposal.id === id(d.proposalId) &&
              proposal.caseId === caseId &&
              proposal.target === target &&
              proposal.version + 1 === item.version &&
              proposal.reason === reason &&
              proposal.action === 'ban' &&
              proposal.proposer === item.assignee &&
              proposal.proposer !== uid &&
              proposal.generation === generation,
            'permission-denied',
          );
          const author = await tx.get(db.doc('moderationRoles/' + id(proposal.proposer)));
          requireValid(
            author.get('active') === true &&
              author.get('role') === 'reviewer' &&
              author.updateTime?.isEqual(proposal.roleVersion) &&
              (await accountsAvailable(db, tx, proposal.proposer)),
            'permission-denied',
          );
        }
        requireValid(
          ban
            ? supervisor && item.state === 'proposed'
            : kind === 'decide' && item.assignee === uid && item.state === 'under_review',
          'permission-denied',
        );
        const decision = ban ? 'ban' : id(d.action);
        state = decision === 'no_action' ? 'dismissed' : 'resolved';
        if (decision !== 'no_action') {
          requireValid(
            rank.includes(decision) &&
              decision !== 'none' &&
              (ban || decision !== 'ban') &&
              rank.indexOf(decision) > rank.indexOf(action) &&
              (decision !== 'suspend' || supervisor),
            'permission-denied',
          );
          const duration = Number(d.durationMinutes);
          if (decision === 'suspend')
            requireValid(
              Number.isSafeInteger(d.durationMinutes) && duration > 0 && duration <= 43200,
            );
          tx.set(stateRef, {
            uid: target,
            generation: ++next,
            origin: {
              caseId,
              generation: next,
              action: decision,
              decider: uid,
              proposer: ban ? proposal.proposer : null,
              approver: ban ? uid : null,
              proposalId: ban ? proposal.id : null,
            },
            action: decision,
            caseId,
            reason,
            decider: uid,
            effectiveAt: createdAt,
            revoked: false,
            until: decision === 'suspend' ? Timestamp.fromMillis(now + duration * 60000) : null,
          });
        }
      }
    }
    const result = {
      state,
      version,
      generation: next,
      ...(proposal ? { proposalId: proposal.id } : {}),
    };
    tx.update(ref, { state, version, assignee, updatedAt: createdAt });
    tx.create(audit, {
      ...record,
      caseId,
      target,
      reason,
      before: item.state,
      proposal,
      action: kind === 'approve' ? 'ban' : (d.action ?? null),
      generation: next,
      result,
    });
    return result;
  });
}
export const moderate = onCall(async (request) => {
  requireValid(localRuntime(), 'permission-denied');
  const token = await verifiedCaller(request);
  return review(getFirestore(), token.uid, token.auth_time, request.data);
});
