import {
  collection,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  orderBy,
  documentId,
  startAfter,
  Timestamp,
  limit,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import { getConfiguredDb } from './firestoreHelpers';
import type { Match } from '../types/domain';

const MATCHES = 'matches';
const SERVER_MATCH_WAIT_MS = 5000;

export function buildMatchId(uidA: string, uidB: string): string {
  return [uidA, uidB].sort().join('_');
}

function matchFromSnapshot(snapshot: Awaited<ReturnType<typeof getDoc>>): Match | null {
  if (!snapshot.exists()) return null;
  return { ...(snapshot.data() as Match), matchId: snapshot.id };
}

export async function getMatch(matchId: string): Promise<Match | null> {
  const db = getConfiguredDb();
  const snapshot = await getDoc(doc(db, MATCHES, matchId));
  return matchFromSnapshot(snapshot);
}

export async function waitForServerCreatedMatch(
  currentUid: string,
  targetUid: string,
  timeoutMs: number = SERVER_MATCH_WAIT_MS,
): Promise<Match | null> {
  const db = getConfiguredDb();
  const matchId = buildMatchId(currentUid, targetUid);
  const matchRef = doc(db, MATCHES, matchId);

  const existing = await getDoc(matchRef);
  const existingMatch = matchFromSnapshot(existing);
  if (existingMatch) return existingMatch;

  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;

    const finish = (match: Match | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      resolve(match);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);

    unsubscribe = onSnapshot(
      matchRef,
      (snapshot) => {
        const match = matchFromSnapshot(snapshot);
        if (match) {
          finish(match);
        }
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe?.();
        reject(error);
      },
    );
  });
}

/**
 * Compatibility wrapper for Connect callers. Match creation is server-authority:
 * this waits briefly for the trusted Function to create matches/{matchId}.
 */
export async function createMatchIfMutualConnect(
  currentUid: string,
  targetUid: string,
): Promise<Match | null> {
  return waitForServerCreatedMatch(currentUid, targetUid);
}

export const MATCHES_QUERY_LIMIT = 50;

export async function listMatchesForUser(
  uid: string,
  limitCount: number = MATCHES_QUERY_LIMIT,
): Promise<Match[]> {
  const db = getConfiguredDb();
  const snapshot = await getDocs(
    query(collection(db, MATCHES), where('memberUids', 'array-contains', uid), limit(limitCount)),
  );
  return snapshot.docs.map((d) => ({ ...(d.data() as Match), matchId: d.id }));
}

export function matchActivity(match: Match): string {
  if (match.updatedAt instanceof Timestamp) return match.updatedAt.valueOf();
  const times = [match.createdAt, match.lastSentAt].filter(
    (time): time is Timestamp => time instanceof Timestamp,
  );
  return (
    times
      .map((time) => time.valueOf())
      .sort()
      .pop() ?? ''
  );
}

export interface MatchHistoryCursor {
  owner: string;
  activity: { time: unknown; id: string } | null;
  legacy: string | null;
}

export async function matchHistoryPage(uid: string, cursor: MatchHistoryCursor | null) {
  if (cursor && cursor.owner !== uid) throw new Error('Account changed.');
  const base = query(
    collection(getConfiguredDb(), MATCHES),
    where('memberUids', 'array-contains', uid),
  );
  const [ordered, legacy] = await Promise.all([
    !cursor || cursor.activity
      ? getDocsFromServer(
          query(
            base,
            orderBy('updatedAt', 'desc'),
            orderBy(documentId(), 'desc'),
            ...(cursor?.activity ? [startAfter(cursor.activity.time, cursor.activity.id)] : []),
            limit(MATCHES_QUERY_LIMIT),
          ),
        )
      : null,
    !cursor || cursor.legacy
      ? getDocsFromServer(
          query(
            base,
            orderBy(documentId()),
            ...(cursor?.legacy ? [startAfter(cursor.legacy)] : []),
            limit(MATCHES_QUERY_LIMIT),
          ),
        )
      : null,
  ]);
  const rows = [
    ...(ordered?.docs ?? []),
    ...(legacy?.docs ?? []).filter((doc) => doc.get('updatedAt') === undefined),
  ];
  const last = ordered?.docs[ordered.docs.length - 1];
  const activity =
    ordered?.size === MATCHES_QUERY_LIMIT && last
      ? { time: last.get('updatedAt'), id: last.id }
      : null;
  const legacyId = legacy?.size === MATCHES_QUERY_LIMIT ? legacy.docs[legacy.size - 1].id : null;
  return {
    matches: rows.map((d) => ({ ...(d.data() as Match), matchId: d.id })),
    cursor: activity || legacyId ? { owner: uid, activity, legacy: legacyId } : null,
  };
}

export function listenMatchesForUser(
  uid: string,
  callback: (matches: Match[]) => void,
  onError?: (error: Error) => void,
  limitCount: number = MATCHES_QUERY_LIMIT,
): () => void {
  const db = getConfiguredDb();
  return onSnapshot(
    query(
      collection(db, MATCHES),
      where('memberUids', 'array-contains', uid),
      orderBy('updatedAt', 'desc'),
      orderBy(documentId(), 'desc'),
      limit(limitCount),
    ),
    { includeMetadataChanges: true },
    (snapshot) => {
      if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
      callback(snapshot.docs.map((d) => ({ ...(d.data() as Match), matchId: d.id })));
    },
    (error) => {
      onError?.(error);
    },
  );
}
