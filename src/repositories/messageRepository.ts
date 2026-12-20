import { callSafety } from './callSafety';
import {
  collection,
  doc,
  getDocsFromServer,
  documentId,
  endBefore,
  Timestamp,
  limitToLast,
  onSnapshot,
  orderBy,
  query,
} from 'firebase/firestore';
import { MESSAGE_TEXT_MAX } from '../config/inputLimits';
import { getConfiguredDb } from './firestoreHelpers';
import type { ChatMessage } from '../types/domain';

function messagesCollection(matchId: string) {
  return collection(getConfiguredDb(), 'matches', matchId, 'messages');
}

export const MESSAGES_QUERY_LIMIT = 100;

/**
 * Listens to the most recent `limitCount` messages, delivered in
 * createdAt-ascending order (limitToLast keeps the newest window, so fresh
 * messages never fall outside the limit).
 */
export function listenMessages(
  matchId: string,
  callback: (messages: ChatMessage[], cached: boolean) => void,
  onError?: (error: Error) => void,
  limitCount: number = MESSAGES_QUERY_LIMIT,
): () => void {
  const pages = new Map<string, { rows: ChatMessage[]; cached: boolean }>();
  let failed = false;
  const stops = (['createdAt', 'sentAt'] as const).map((field) =>
    onSnapshot(
      query(
        messagesCollection(matchId),
        orderBy(field),
        orderBy(documentId()),
        limitToLast(limitCount),
      ),
      { includeMetadataChanges: true },
      (snapshot) => {
        if (failed) return;
        pages.set(field, {
          rows: snapshot.docs.map(
            (d) => ({ ...d.data(), id: d.id, createdAt: d.get(field) }) as ChatMessage,
          ),
          cached: snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites,
        });
        const legacy = pages.get('createdAt'),
          current = pages.get('sentAt');
        if (legacy && current)
          callback(
            [...legacy.rows, ...current.rows].slice(-limitCount),
            legacy.cached || current.cached,
          );
      },
      (error) => {
        failed = true;
        onError?.(error);
      },
    ),
  );
  return () => stops.forEach((stop) => stop());
}

export async function olderMessages(matchId: string, oldest: ChatMessage): Promise<ChatMessage[]> {
  if (!oldest.id || !(oldest.createdAt instanceof Timestamp))
    throw new Error('History position unavailable.');
  const field = oldest.sentAt ? 'sentAt' : 'createdAt';
  const load = async (key: string, size: number, before: boolean) => {
    const snap = await getDocsFromServer(
      query(
        messagesCollection(matchId),
        orderBy(key),
        orderBy(documentId()),
        ...(before ? [endBefore(oldest.createdAt, oldest.id)] : []),
        limitToLast(size),
      ),
    );
    return snap.docs.map((d) => ({ ...d.data(), id: d.id, createdAt: d.get(key) }) as ChatMessage);
  };
  const rows = await load(field, MESSAGES_QUERY_LIMIT, true);
  if (field === 'sentAt' && rows.length < MESSAGES_QUERY_LIMIT)
    return [...(await load('createdAt', MESSAGES_QUERY_LIMIT - rows.length, false)), ...rows];
  return rows;
}

/**
 * fromUid must be the real authenticated uid passed in by the caller.
 * Never a hardcoded placeholder.
 */
export function allocateMessageId(matchId: string): string {
  return doc(messagesCollection(matchId)).id;
}

export async function sendMessage(
  matchId: string,
  fromUid: string,
  text: string,
  messageId = allocateMessageId(matchId),
): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('Message text is empty. Write something before sending.');
  }
  if (trimmed.length > MESSAGE_TEXT_MAX) {
    throw new Error(`Message text must be ${MESSAGE_TEXT_MAX} characters or fewer.`);
  }
  const result = await callSafety(fromUid, { kind: 'message', matchId, messageId, text: trimmed });
  if (result !== true) throw new Error('Message delivery unconfirmed.');
}
