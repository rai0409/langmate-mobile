import { callSafety } from './callSafety';
import { doc, getDoc } from 'firebase/firestore';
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
  await callSafety(fromUid, { kind: 'swipe', target: toUid, action });
}
export async function getSwipe(fromUid: string, toUid: string): Promise<Swipe | null> {
  const db = getConfiguredDb();
  const snapshot = await getDoc(doc(db, SWIPES, buildSwipeId(fromUid, toUid)));
  return snapshot.exists() ? (snapshot.data() as Swipe) : null;
}
