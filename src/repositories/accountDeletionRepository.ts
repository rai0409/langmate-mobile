import { doc, onSnapshot } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { auth, requireAuth } from '../firebase/config';
import { getConfiguredDb } from './firestoreHelpers';
export type DeletionRequest = {
  status: string;
  requestGeneration?: string;
  scheduledFor?: { toDate(): Date };
};
function uid() {
  const value = auth?.currentUser?.uid;
  if (!value) throw new Error('Sign in again.');
  return value;
}
function callLifecycle(name: string, uid: string, generation: string | null) {
  return httpsCallable(
    getFunctions(requireAuth().app, 'asia-northeast1'),
    name,
  )({ uid, generation });
}
export function createDeletionRequest(uid: string, generation: string | null) {
  return callLifecycle('requestAccountDeletion', uid, generation);
}
export function cancelDeletionRequest(uid: string, generation: string | null) {
  return callLifecycle('cancelAccountDeletion', uid, generation);
}
export function listenDeletionRequest(cb: (v: DeletionRequest | null) => void) {
  const id = uid();
  return onSnapshot(doc(getConfiguredDb(), 'accountDeletionRequests', id), (s) =>
    cb(s.exists() ? (s.data() as DeletionRequest) : null),
  );
}
