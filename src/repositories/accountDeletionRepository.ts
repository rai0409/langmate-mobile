import { doc, onSnapshot, Timestamp, type DocumentData } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { requireAuth } from '../firebase/config';
import { getConfiguredDb } from './firestoreHelpers';
export type DeletionRequest = {
  status: string;
  requestGeneration?: string;
  scheduledFor?: { toDate(): Date };
};
function displayRequest(uid: string, data: DocumentData): DeletionRequest {
  const { status, requestGeneration } = data;
  if (status === 'scheduled' || status === 'cancelled') {
    if (
      data.uid !== uid ||
      data.requestId !== uid ||
      data.requestedBy !== uid ||
      !(data.scheduledFor instanceof Timestamp) ||
      (status === 'scheduled'
        ? data.cancelledAt != null
        : !(data.cancelledAt instanceof Timestamp)) ||
      (data.nextAttemptAt !== undefined &&
        (!(data.nextAttemptAt instanceof Timestamp) ||
          !data.nextAttemptAt.isEqual(data.scheduledFor))) ||
      Object.keys(data).some(
        (key) =>
          ![
            'uid',
            'requestId',
            'requestedBy',
            'status',
            'reasonCategory',
            'retentionPolicyVersion',
            'requestedAt',
            'updatedAt',
            'scheduledFor',
            'nextAttemptAt',
            'cancelledAt',
            'requestGeneration',
            'lifecycleVersion',
            'previousGeneration',
          ].includes(key),
      ) ||
      (data.lifecycleVersion === undefined
        ? data.previousGeneration !== undefined ||
          (requestGeneration !== undefined &&
            (typeof requestGeneration !== 'string' || !/^\d+:\d+$/.test(requestGeneration)))
        : data.lifecycleVersion !== 2 ||
          !(data.nextAttemptAt instanceof Timestamp) ||
          !(data.requestedAt instanceof Timestamp) ||
          data.scheduledFor.valueOf() < data.requestedAt.valueOf() ||
          !(data.updatedAt instanceof Timestamp) ||
          !(data.previousGeneration === null || typeof data.previousGeneration === 'string') ||
          typeof requestGeneration !== 'string' ||
          !/^v2:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestGeneration))
    ) {
      return { status: 'unavailable' };
    }
  }
  return { status: typeof status === 'string' ? status : 'unavailable', requestGeneration };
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
export function listenDeletionRequest(
  uid: string,
  cb: (v: DeletionRequest | null | undefined) => void,
  onError: () => void,
) {
  return onSnapshot(
    doc(getConfiguredDb(), 'accountDeletionRequests', uid),
    { includeMetadataChanges: true },
    (s) =>
      cb(
        s.metadata.fromCache || s.metadata.hasPendingWrites
          ? undefined
          : s.exists()
            ? displayRequest(uid, s.data())
            : null,
      ),
    onError,
  );
}
