import { accepted, premium, receipt, validReceipt } from './policy';
import { normal } from './moderationPolicy';
import { verifiedCaller } from './verifiedCaller';
import { FieldPath, getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { accountsAvailable, safeIntake } from './accountAccess';

const pageSize = 50;

export const discoverPage = onCall({ region: 'asia-northeast1' }, async (request) => {
  const { uid } = await verifiedCaller(request);
  const cursor = request.data?.cursor;
  if (
    cursor !== null &&
    (cursor?.owner !== uid ||
      typeof cursor.id !== 'string' ||
      !cursor.id ||
      cursor.id.includes('/') ||
      Buffer.byteLength(cursor.id) > 1500)
  ) {
    throw new HttpsError('invalid-argument', 'Invalid profile cursor.');
  }
  const db = getFirestore();
  return db.runTransaction(
    async (tx) => {
      if (!(await accountsAvailable(db, tx, uid)) || !(await accepted(db, tx, uid)))
        throw new HttpsError('permission-denied', 'Account unavailable.');
      const ordered = db
        .collection('profiles')
        .where('isDiscoverable', '==', true)
        .orderBy(FieldPath.documentId());
      const target = request.data?.target;
      if (
        target !== undefined &&
        (typeof target !== 'string' ||
          !target ||
          target.includes('/') ||
          Buffer.byteLength(target) > 1500)
      )
        throw new HttpsError('invalid-argument', 'Invalid profile.');
      const batch =
        target === undefined
          ? cursor
            ? ordered.startAfter(cursor.id)
            : ordered
          : ordered.where(FieldPath.documentId(), '==', target);
      const page = await tx.get(batch.limit(pageSize));
      const profiles = [];
      const candidates = page.docs.filter(
        (p) =>
          p.id !== uid &&
          ![
            'mock-current-user',
            'mock-haruka',
            'mock-oliver',
            'mock-jiwoo',
            'mock-lucia',
            'mock-camille',
          ].includes(p.id),
      );
      const checks = candidates.flatMap(({ id }) => [
        db.doc(`blocks/${uid}_${id}`),
        db.doc(`blocks/${id}_${uid}`),
        db.doc(`swipes/${uid}_${id}`),
        db.doc(`accountDeletionRequests/${id}`),
        db.doc(`userModerationStatus/${id}`),
        receipt(db, id),
      ]);
      const expanded = candidates.filter(
        (doc) => doc.get('nativeLangs')?.length > 1 || doc.get('targetLangs')?.length > 1,
      );
      const grants = expanded.length
        ? await tx.getAll(...expanded.map((doc) => db.doc('entitlements/' + doc.id)))
        : [];
      const paid = new Set(
        grants.filter((doc) => premium(doc.data(), doc.id)).map((doc) => doc.id),
      );
      const snapshots = checks.length ? await tx.getAll(...checks) : [];
      for (const [index, profile] of candidates.entries()) {
        const target = profile.id;
        const [outgoing, incoming, swipe, deletion, moderation, ack] = snapshots.slice(
          index * 6,
          index * 6 + 6,
        );
        if (
          !validReceipt(ack.data(), target, ack.readTime) ||
          !normal(moderation.data(), target) ||
          outgoing.exists ||
          incoming.exists ||
          swipe.exists ||
          (deletion.exists && !safeIntake(deletion))
        )
          continue;
        // Only return public fields consumed by the profile and matching UI.
        const data = profile.data();
        if ((data.nativeLangs?.length > 1 || data.targetLangs?.length > 1) && !paid.has(target)) {
          data.nativeLangs = [data.nativeLang].filter(Boolean);
          data.targetLangs = [data.targetLang].filter(Boolean);
        }
        const publicFields = [
          'displayName',
          'avatarUrl',
          'photoURL',
          'nativeLang',
          'targetLang',
          'nativeLangs',
          'targetLangs',
          'level',
          'learningGoal',
          'interests',
          'availableTimes',
          'country',
          'bio',
        ];
        profiles.push({
          ...Object.fromEntries(
            publicFields.filter((k) => data[k] !== undefined).map((k) => [k, data[k]]),
          ),
          uid: target,
          isDiscoverable: true,
        });
      }
      return {
        profiles,
        cursor: page.size === pageSize ? { owner: uid, id: page.docs[page.size - 1].id } : null,
      };
    },
    { readOnly: true },
  );
});
