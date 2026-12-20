import { accepted } from './policy';
import { verifiedCaller } from './verifiedCaller';
import { FieldPath, FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { accountsAvailable } from './accountAccess';

export const acknowledgeChat = onCall({ region: 'asia-northeast1' }, async (request) => {
  const { uid } = await verifiedCaller(request);
  const { matchId, messageId } = request.data ?? {};
  if (
    ![matchId, messageId].every(
      (id) =>
        typeof id === 'string' && id.length && !id.includes('/') && Buffer.byteLength(id) <= 1500,
    )
  )
    throw new HttpsError('invalid-argument', 'Invalid chat position.');
  const db = getFirestore();
  const match = db.collection('matches').doc(matchId);
  return db.runTransaction(async (tx) => {
    if (!(await accepted(db, tx, uid)))
      throw new HttpsError('permission-denied', 'Access required.');
    const members = (await tx.get(match)).get('memberUids');
    if (
      !Array.isArray(members) ||
      members.length !== 2 ||
      !members.includes(uid) ||
      !(await accountsAvailable(db, tx, ...members))
    )
      throw new HttpsError('permission-denied', 'Chat unavailable.');
    const partner = members.find((id) => id !== uid);
    if (!partner || !(await accepted(db, tx, partner)))
      throw new HttpsError('permission-denied', 'Chat unavailable.');
    const blocks = await tx.getAll(
      db.doc(`blocks/${partner}_${uid}`),
      db.doc(`blocks/${uid}_${partner}`),
    );
    if (blocks.some((b) => b.exists))
      throw new HttpsError('permission-denied', 'Chat unavailable.');
    const head = async (field: string) =>
      (
        await tx.get(
          match
            .collection('messages')
            .orderBy(field, 'desc')
            .orderBy(FieldPath.documentId(), 'desc')
            .limit(1),
        )
      ).docs[0];
    const canonical = await head('sentAt');
    const latest = canonical ?? (await head('createdAt'));
    if (latest?.id !== messageId) return false;
    const stamp = canonical ? latest.get('sentAt') : latest.createTime;
    if (!(stamp instanceof Timestamp)) return false;
    const ref = match.collection('memberStates').doc(uid);
    const state = await tx.get(ref);
    if (!canonical && state.get('readCanonical') === true) return false;
    const prior = state.get('lastReadAt');
    if (
      state.get('readPositionVersion') === 2 &&
      (state.get('readCanonical') === true || !canonical) &&
      prior instanceof Timestamp &&
      (prior.valueOf() > stamp.valueOf() ||
        (prior.isEqual(stamp) &&
          Buffer.compare(
            Buffer.from(String(state.get('lastReadMessageId') ?? '')),
            Buffer.from(messageId),
          ) >= 0))
    )
      return false;
    tx.set(
      ref,
      {
        readPositionVersion: 2,
        readCanonical: Boolean(canonical),
        legacyObservedAt: latest.readTime,
        lastReadAt: stamp,
        lastReadMessageId: messageId,
        unreadCount: 0,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return true;
  });
});
