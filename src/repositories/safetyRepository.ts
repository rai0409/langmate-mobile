import { callSafety } from './callSafety';
import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import { getConfiguredDb } from './firestoreHelpers';
import { REPORT_DETAILS_MAX } from '../config/inputLimits';
import type { Block, ReportReason } from '../types/domain';

const BLOCKS = 'blocks';
const BLOCK_WINDOW_LIMIT = 500;

export function buildBlockId(blockerUid: string, blockedUid: string): string {
  return `${blockerUid}_${blockedUid}`;
}

export async function blockUser(blockerUid: string, blockedUid: string): Promise<void> {
  const db = getConfiguredDb();
  const block: Block = {
    blockerUid,
    blockedUid,
    createdAt: serverTimestamp(),
  };
  await setDoc(doc(db, BLOCKS, buildBlockId(blockerUid, blockedUid)), block);
}

/**
 * Returns every block record involving `uid`: blocks the user created
 * (outgoing) and blocks created against the user (incoming). Firestore has
 * no OR query across two fields without composite tricks, so this runs two
 * simple single-field queries and merges — no composite index required.
 */
export async function listBlocksForUser(uid: string): Promise<Block[]> {
  const db = getConfiguredDb();
  const [outgoing, incoming] = await Promise.all([
    getDocs(
      query(collection(db, BLOCKS), where('blockerUid', '==', uid), limit(BLOCK_WINDOW_LIMIT + 1)),
    ),
    getDocs(
      query(collection(db, BLOCKS), where('blockedUid', '==', uid), limit(BLOCK_WINDOW_LIMIT + 1)),
    ),
  ]);
  const merged = new Map<string, Block>();
  for (const snapshot of [outgoing, incoming]) {
    if (snapshot.size > BLOCK_WINDOW_LIMIT)
      throw new Error('Block list exceeds the supported window.');
    for (const d of snapshot.docs) {
      merged.set(d.id, d.data() as Block);
    }
  }
  return [...merged.values()];
}

export async function isBlockedBetween(uidA: string, uidB: string): Promise<boolean> {
  return isUidBlocked(toBlockSets(uidA, await listBlocksForUser(uidA)), uidB);
}

/**
 * Realtime variant of listBlocksForUser: two listeners (outgoing/incoming)
 * merged into one callback. Returns a single unsubscribe for both.
 */
export function listenBlocksForUser(
  uid: string,
  callback: (blocks: Block[]) => void,
  onError?: (error: Error) => void,
): () => void {
  const db = getConfiguredDb();
  const docsById = new Map<string, Block>();
  const seen = { outgoing: false, incoming: false };

  const emit = () => {
    if (seen.outgoing && seen.incoming) {
      callback([...docsById.values()]);
    }
  };

  const subscribe = (field: 'blockerUid' | 'blockedUid', side: 'outgoing' | 'incoming') =>
    onSnapshot(
      query(collection(db, BLOCKS), where(field, '==', uid), limit(BLOCK_WINDOW_LIMIT + 1)),
      { includeMetadataChanges: true },
      (snapshot) => {
        for (const change of snapshot.docChanges()) {
          if (change.type === 'removed') {
            docsById.delete(change.doc.id);
          } else {
            docsById.set(change.doc.id, change.doc.data() as Block);
          }
        }
        seen[side] =
          !snapshot.metadata.fromCache &&
          !snapshot.metadata.hasPendingWrites &&
          snapshot.size <= BLOCK_WINDOW_LIMIT;
        if (!seen[side]) {
          onError?.(new Error('Block list verification unavailable.'));
          return;
        }
        emit();
      },
      (error) => {
        seen[side] = false;
        onError?.(error);
      },
    );

  const unsubOutgoing = subscribe('blockerUid', 'outgoing');
  const unsubIncoming = subscribe('blockedUid', 'incoming');
  return () => {
    unsubOutgoing();
    unsubIncoming();
  };
}

export interface BlockSets {
  /** uids the current user has blocked (outgoing). */
  blockedByMe: Set<string>;
  /** uids that have blocked the current user (incoming). */
  blockedMe: Set<string>;
}

/** Splits raw block records into the two uid sets screens filter against. */
export function toBlockSets(currentUid: string, blocks: Block[]): BlockSets {
  const blockedByMe = new Set<string>();
  const blockedMe = new Set<string>();
  for (const block of blocks) {
    if (block.blockerUid === currentUid) blockedByMe.add(block.blockedUid);
    if (block.blockedUid === currentUid) blockedMe.add(block.blockerUid);
  }
  return { blockedByMe, blockedMe };
}

/** True when `otherUid` should be hidden from the current user. */
export function isUidBlocked(sets: BlockSets, otherUid: string): boolean {
  return sets.blockedByMe.has(otherUid) || sets.blockedMe.has(otherUid);
}

export async function reportUser(
  reporterUid: string,
  reportedUid: string,
  reason: ReportReason,
  details?: string,
  operationId = doc(collection(getConfiguredDb(), 'reports')).id,
  evidence?: { matchId: string; messageId: string },
): Promise<void> {
  const trimmedDetails = details?.trim();
  if (reportedUid === reporterUid) {
    throw new Error('You cannot report yourself.');
  }
  if (trimmedDetails && trimmedDetails.length > REPORT_DETAILS_MAX) {
    throw new Error(`Report details must be ${REPORT_DETAILS_MAX} characters or fewer.`);
  }
  await callSafety(reporterUid, {
    kind: 'report',
    ...evidence,
    target: reportedUid,
    operationId,
    reason,
    details: trimmedDetails ?? '',
  });
}
