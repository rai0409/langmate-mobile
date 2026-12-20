import { disableNetwork, enableNetwork } from 'firebase/firestore';
import { makeRetryLimitError } from '../utils/retryLimit';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { auth, db, firebaseApp } from '../firebase/config';

export async function callSafety(uid: string, data: Record<string, unknown>) {
  const user = auth?.currentUser;
  if (!firebaseApp || !user || user.uid !== uid) throw new Error('Sign in again.');
  try {
    const response = await httpsCallable(
      getFunctions(firebaseApp, 'asia-northeast1'),
      'safety',
    )({ ...data, actor: uid });
    if (auth?.currentUser !== user) throw new Error('Session changed.');
    if (data.kind === 'acceptPolicy' && db) {
      // The emulator can evaluate new profile reads at the start time of a
      // pre-consent watch. Reopen the stream before resubscribing to profiles.
      await disableNetwork(db);
      await enableNetwork(db);
      if (auth?.currentUser !== user) throw new Error('Session changed.');
    }
    return response.data;
  } catch (e) {
    const failure = e as { code?: unknown; details?: { retryAt?: unknown } } | null;
    const limit = makeRetryLimitError(failure?.code, failure?.details?.retryAt);
    if (limit) throw limit;
    if (typeof failure?.code === 'string') {
      const code = failure.code.replace(/^functions\//, '');
      throw Object.assign(new Error('Request unavailable.'), { code });
    }
    throw e;
  }
}
