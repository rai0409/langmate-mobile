import { initializeApp } from 'firebase-admin/app';
import './config/runtime';

initializeApp();

export { incrementUnreadForMessage } from './unread';
export { createMatchForMutualConnect } from './matchCreation';
export * from './notificationOutbox';
export { deliverNotificationOutbox, retryNotificationOutbox } from './pushProcessor';
export * from './accountDeletion';
export {
  processAccountDeletionRequests,
  scheduleAccountDeletionRequest,
} from './accountDeletionProcessor';
export * from './moderation';
export { requestAccountDeletion, cancelAccountDeletion } from './accountDeletionLifecycle';

export { observeDeletionOutcome } from './accountDeletionFinalization';
