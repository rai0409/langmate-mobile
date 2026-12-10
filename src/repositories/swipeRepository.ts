import { doc, getDoc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { getConfiguredDb } from './firestoreHelpers';
import type { Swipe, SwipeAction } from '../types/domain';

const SWIPES = 'swipes';

export function buildSwipeId(fromUid: string, toUid: string): string {
  return `${fromUid}_${toUid}`;
}

export async function createSwipe(
  fromUid: string,
  toUid: string,
  action: SwipeAction,
): Promise<void> {
  const db = getConfiguredDb();
  const swipe: Swipe = {
    fromUid,
    toUid,
    action,
    createdAt: serverTimestamp(),
  };
  const ref = doc(db, SWIPES, buildSwipeId(fromUid, toUid));
  await runTransaction(db, async (transaction) => {
    const existing = await transaction.get(ref);
    if (!existing.exists()) {
      transaction.set(ref, swipe);
      return;
    }
    const saved = existing.data();
    if (saved.fromUid !== fromUid || saved.toUid !== toUid || saved.action !== action) {
      throw new Error('A different decision has already been saved.');
    }
    // Recheck write authorization on retry, including blocks and account claims.
    transaction.set(ref, saved);
  });
}

export async function getSwipe(fromUid: string, toUid: string): Promise<Swipe | null> {
  const db = getConfiguredDb();
  const snapshot = await getDoc(doc(db, SWIPES, buildSwipeId(fromUid, toUid)));
  return snapshot.exists() ? (snapshot.data() as Swipe) : null;
}
