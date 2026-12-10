import {
  collection,
  doc,
  getDocsFromServer,
  documentId,
  endBefore,
  Timestamp,
  increment,
  limitToLast,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  runTransaction,
} from 'firebase/firestore';
import { USE_SERVER_UNREAD_AUTHORITY } from '../config/unreadAuthority';
import { MESSAGE_TEXT_MAX } from '../config/inputLimits';
import { getConfiguredDb } from './firestoreHelpers';
import { memberStateDocRef } from './memberStateRepository';
import type { ChatMessage, Match } from '../types/domain';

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
  const db = getConfiguredDb();
  const matchRef = doc(db, 'matches', matchId);
  const message: ChatMessage = {
    fromUid,
    text: trimmed,
    sentAt: serverTimestamp(),
  };
  const messageRef = doc(messagesCollection(matchId), messageId);
  const commit = (confirmOnly: boolean) =>
    runTransaction(db, async (tx) => {
      const [matchSnapshot, prior] = await Promise.all([tx.get(matchRef), tx.get(messageRef)]);
      const match = matchSnapshot.data() as Match | undefined;
      const otherUid = match?.memberUids.find((uid) => uid !== fromUid);
      if (!match || !match.memberUids.includes(fromUid) || !otherUid)
        throw Object.assign(new Error('Chat unavailable.'), { code: 'permission-denied' });
      if (prior.exists()) {
        if (prior.get('fromUid') !== fromUid || prior.get('text') !== trimmed) {
          throw Object.assign(new Error('This message ID already belongs to a different send.'), {
            code: 'already-exists',
          });
        }
        // An identical summary write revalidates both account and block guards at commit.
        tx.set(matchRef, matchSnapshot.data()!);
        return;
      }
      if (confirmOnly) throw new Error('No committed send to confirm.');
      tx.set(messageRef, message);
      tx.set(
        doc(db, 'matches', matchId),
        {
          lastMessage: trimmed,
          lastMessageId: messageId,
          lastSentAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      if (!USE_SERVER_UNREAD_AUTHORITY) {
        tx.set(
          memberStateDocRef(matchId, otherUid),
          {
            unreadCount: increment(1),
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        );
      }
    });
  try {
    await commit(false);
  } catch (original) {
    // A concurrent transaction can win before Rules evaluate this creation.
    // Confirm only an existing identical send under the same authorization.
    try {
      await commit(true);
    } catch {
      throw original;
    }
  }
}
