import { accountsAvailable } from './accountAccess';
import { accepted } from './policy';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import {
  DELIVERY_PROVIDER_NOT_CONFIGURED,
  NOTIFICATION_TYPE_MESSAGE_RECEIVED,
  OUTBOX_STATUS_PENDING,
  createNotificationOutboxRecord,
} from './notificationOutbox';

type MatchDocument = {
  memberUids?: unknown;
};

type MessageDocument = {
  fromUid?: unknown;
};

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export const incrementUnreadForMessage = onDocumentCreated(
  'matches/{matchId}/messages/{messageId}',
  async (event) => {
    const messageSnapshot = event.data;
    if (!messageSnapshot) {
      return;
    }

    const { matchId, messageId } = event.params;
    const message = messageSnapshot.data() as MessageDocument | undefined;
    if (!message) {
      return;
    }

    const senderUid = message.fromUid;

    if (typeof senderUid !== 'string' || senderUid.length === 0) {
      return;
    }

    const db = getFirestore();
    await db.runTransaction(async (tx) => {
      const matchSnapshot = await tx.get(db.doc(`matches/${matchId}`));
      if (!matchSnapshot.exists) {
        return;
      }

      const match = matchSnapshot.data() as MatchDocument | undefined;
      const memberUids = match?.memberUids;
      if (!isStringArray(memberUids) || !memberUids.includes(senderUid)) {
        return;
      }

      const recipientUids = memberUids.filter((uid) => uid !== senderUid);
      if (memberUids.length !== 2 || recipientUids.length !== 1) {
        return;
      }

      const recipientUid = recipientUids[0];
      if (!(await accountsAvailable(db, tx, senderUid, recipientUid))) return;
      if (!(await accepted(db, tx, senderUid, recipientUid))) return;
      const stateRef = db.doc(`matches/${matchId}/memberStates/${recipientUid}`);
      const [state, outgoing, incoming, current] = await tx.getAll(
        stateRef,
        db.doc(`blocks/${senderUid}_${recipientUid}`),
        db.doc(`blocks/${recipientUid}_${senderUid}`),
        messageSnapshot.ref,
      );
      if (
        current.data()?.fromUid !== senderUid ||
        outgoing.exists ||
        incoming.exists ||
        !current.createTime?.isEqual(messageSnapshot.createTime)
      )
        return;
      const readAt = state.get('lastReadAt');
      const sentAt = current.get('sentAt');
      const canonical = sentAt instanceof Timestamp;
      const createdAt = canonical ? sentAt : current.createTime;
      const observed = state.get('legacyObservedAt');
      if (
        !canonical &&
        state.get('readPositionVersion') === 2 &&
        observed instanceof Timestamp &&
        createdAt &&
        createdAt.valueOf() <= observed.valueOf()
      )
        return;
      if (
        state.get('readPositionVersion') === 2 &&
        state.get('readCanonical') === true &&
        !canonical
      )
        return;
      if (
        state.get('readPositionVersion') === 2 &&
        (state.get('readCanonical') === true || !canonical) &&
        readAt instanceof Timestamp &&
        createdAt instanceof Timestamp &&
        (createdAt.valueOf() < readAt.valueOf() ||
          (createdAt.isEqual(readAt) &&
            Buffer.compare(
              Buffer.from(messageId),
              Buffer.from(String(state.get('lastReadMessageId') ?? '')),
            ) <= 0))
      )
        return;
      if (
        !(await createNotificationOutboxRecord(tx, {
          type: NOTIFICATION_TYPE_MESSAGE_RECEIVED,
          matchId,
          messageId,
          senderUid,
          recipientUid,
          status: OUTBOX_STATUS_PENDING,
          deliveryProvider: DELIVERY_PROVIDER_NOT_CONFIGURED,
        }))
      )
        return;
      tx.set(
        db.doc(`matches/${matchId}/memberStates/${recipientUid}`),
        {
          unreadCount: FieldValue.increment(1),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    });
  },
);
