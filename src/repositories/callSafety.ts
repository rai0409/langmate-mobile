import { getFunctions, httpsCallable } from 'firebase/functions';
import { auth, firebaseApp } from '../firebase/config';

export async function callSafety(uid: string, data: Record<string, unknown>) {
  const user = auth?.currentUser;
  if (!firebaseApp || !user || user.uid !== uid) throw new Error('Sign in again.');
  try {
    const response = await httpsCallable(
      getFunctions(firebaseApp, 'asia-northeast1'),
      'safety',
    )({ ...data, actor: uid });
    if (auth?.currentUser !== user) throw new Error('Session changed.');
    return response.data;
  } catch (e) {
    const retryAt = (e as { details?: { retryAt?: number } }).details?.retryAt;
    if (retryAt)
      throw new Error('Limit reached. Retry after ' + new Date(retryAt).toLocaleString());
    if (typeof (e as { code?: unknown }).code === 'string') {
      const code = (e as { code: string }).code.replace(/^functions\//, '');
      throw Object.assign(new Error('Request unavailable.'), { code });
    }
    throw e;
  }
}
