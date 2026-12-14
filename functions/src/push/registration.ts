import { createHash, randomUUID } from 'node:crypto';
import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { accepted } from '../policy';
import { verifiedCaller } from '../verifiedCaller';
import { accountsAvailable, intakeAvailable } from '../accountAccess';
import { localRuntime } from '../config/isolation';
import { isExpoPushToken } from './provider';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

type Registration = {
  secret: string;
  sequence: number;
  token?: string;
  platform?: string;
  action: 'register' | 'disable';
  uid: string;
};

export async function applyRegistration(
  db: Firestore,
  caller: string,
  input: Registration,
  authTime?: number,
) {
  if (!localRuntime()) throw new HttpsError('failed-precondition', 'Registration is closed.');
  if (
    !input ||
    typeof input.secret !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.secret) ||
    !Number.isSafeInteger(input.sequence) ||
    input.sequence < 1 ||
    !['register', 'disable'].includes(input.action) ||
    typeof input.uid !== 'string' ||
    !input.uid ||
    input.uid.includes('/') ||
    input.uid.length > 128
  )
    throw new HttpsError('invalid-argument', 'Invalid registration.');
  const registering = input.action === 'register';
  if (
    registering &&
    (caller !== input.uid ||
      typeof input.token !== 'string' ||
      input.token.length > 4096 ||
      !isExpoPushToken(input.token) ||
      !['ios', 'android'].includes(input.platform ?? ''))
  )
    throw new HttpsError('invalid-argument', 'Invalid registration.');
  const deviceId = digest(input.secret);
  const device = db.doc('users/' + input.uid + '/pushTokens/' + deviceId);
  const key = input.token && registering ? digest(input.token) : undefined;
  return db.runTransaction(async (tx) => {
    if (!(await (registering ? accountsAvailable : intakeAvailable)(db, tx, input.uid))) {
      if (!registering) return { status: 'account_closed' };
      throw new HttpsError('failed-precondition', 'Account unavailable.');
    }
    const current = await tx.get(device);
    // A different authenticated account may drain a prior logout only with the
    // installation secret. It cannot create a registration for the prior UID.
    if (!registering && !current.exists && caller !== input.uid)
      throw new HttpsError('failed-precondition', 'Original session required.');
    if (
      registering &&
      typeof current.get('authTime') === 'number' &&
      (authTime === undefined || authTime < current.get('authTime'))
    )
      return { status: 'superseded' };
    const previousSequence = current.get('sequence') ?? 0;
    if (input.sequence <= previousSequence) return { status: 'superseded' };
    const prior = current.get('tokenKey');
    const index = key ? db.doc('pushTokenOwners/' + key) : undefined;
    const oldIndex =
      typeof prior === 'string' && prior !== key ? db.doc('pushTokenOwners/' + prior) : undefined;
    const owner = index ? await tx.get(index) : undefined;
    const oldOwner = oldIndex ? await tx.get(oldIndex) : undefined;
    if (registering) {
      const legacy = await tx.get(
        db.collectionGroup('pushTokens').where('token', '==', input.token).limit(2),
      );
      if (legacy.docs.some((row) => !row.ref.isEqual(device)))
        throw new HttpsError('already-exists', 'Registration conflict.');
    }
    if (owner?.exists && (owner.get('uid') !== input.uid || owner.get('deviceId') !== deviceId))
      throw new HttpsError('already-exists', 'Registration conflict.');
    if (oldOwner?.get('uid') === input.uid && oldOwner.get('deviceId') === deviceId)
      tx.delete(oldOwner.ref);
    if (index) tx.set(index, { uid: input.uid, deviceId });
    const sameRegistration =
      registering &&
      current.get('enabled') === true &&
      (current.get('authTime') ?? null) === (authTime ?? null) &&
      current.get('uid') === input.uid &&
      current.get('deviceId') === deviceId &&
      current.get('token') === input.token &&
      prior === key &&
      owner?.get('uid') === input.uid &&
      owner.get('deviceId') === deviceId &&
      typeof current.get('generation') === 'string' &&
      current.get('generation').length > 0;
    tx.set(device, {
      uid: input.uid,
      deviceId,
      sequence: input.sequence,
      authTime: authTime ?? null,
      generation: sameRegistration ? current.get('generation') : randomUUID(),
      enabled: registering,
      token: registering ? input.token : null,
      tokenKey: key ?? null,
      platform: input.platform ?? null,
      invalidReason: registering ? null : 'session_closed',
      createdAt: current.get('createdAt') ?? FieldValue.serverTimestamp(),
      lastSeenAt: FieldValue.serverTimestamp(),
    });
    return { status: registering ? 'registered' : 'disabled' };
  });
}

export const updatePushRegistration = onCall(async (request) => {
  if (!localRuntime()) throw new HttpsError('failed-precondition', 'Registration is closed.');
  const caller = await verifiedCaller(request);
  if (
    request.data?.action === 'register' &&
    !(await getFirestore().runTransaction((tx) => accepted(getFirestore(), tx, caller.uid)))
  )
    throw new HttpsError('permission-denied', 'Access required.');
  return applyRegistration(getFirestore(), caller.uid, request.data, caller.auth_time);
});
