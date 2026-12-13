import { initializeApp } from 'firebase-admin/app';
import './config/runtime';

import { onInit } from 'firebase-functions/v2/core';
import { localRuntime, emulatorProject } from './config/isolation';

onInit(() => {
  if (!localRuntime()) throw new Error('Functions runtime environment is not approved.');
  initializeApp({ projectId: emulatorProject, storageBucket: emulatorProject + '.appspot.com' });
});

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
export { discoverPage } from './discovery';
export { acknowledgeChat } from './readPosition';

export { updatePushRegistration } from './push/registration';
export { safety } from './safety';
