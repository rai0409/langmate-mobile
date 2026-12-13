import { Timestamp, type DocumentData } from 'firebase-admin/firestore';

export function effectiveAction(data: DocumentData | undefined, uid: string, now = Date.now()) {
  if (!data) return 'none';
  if (
    data.uid !== uid ||
    !Number.isSafeInteger(data.generation) ||
    data.generation < 1 ||
    !(data.effectiveAt instanceof Timestamp) ||
    data.effectiveAt.toMillis() > now ||
    typeof data.revoked !== 'boolean'
  )
    return 'invalid';
  if (data.action === 'suspend') {
    if (!(data.until instanceof Timestamp) || data.until.toMillis() <= data.effectiveAt.toMillis())
      return 'invalid';
    if (data.until.toMillis() <= now) return 'none';
  } else if (!['warn', 'restrict', 'ban'].includes(data.action) || data.until !== null)
    return 'invalid';
  return data.revoked ? 'none' : String(data.action);
}
export function normal(data: DocumentData | undefined, uid: string) {
  return ['none', 'warn'].includes(effectiveAction(data, uid));
}
