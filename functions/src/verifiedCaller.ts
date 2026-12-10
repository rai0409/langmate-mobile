import { getAuth } from 'firebase-admin/auth';
import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
export async function verifiedCaller(request: CallableRequest) {
  const bearer = request.rawRequest.get('authorization')?.match(/^Bearer (\S+)$/i);
  if (!bearer) throw new HttpsError('unauthenticated', 'Sign in again.');
  const token = await getAuth()
    .verifyIdToken(bearer[1], true)
    .catch(() => {
      throw new HttpsError('unauthenticated', 'Sign in again.');
    });
  if (token.uid !== request.auth?.uid) throw new HttpsError('unauthenticated', 'Sign in again.');
  return token;
}
