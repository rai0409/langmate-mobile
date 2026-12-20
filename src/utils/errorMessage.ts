import { getSafeErrorMessage } from './errorLogging';
import { getRetryLimitMessage } from './retryLimit';

/** Return only local retry notices and fixed descriptions for unknown errors. */
export function getErrorMessage(error: unknown, fallback?: string): string {
  const message = getRetryLimitMessage(error) ?? getSafeErrorMessage(error);
  return message || fallback || 'Something went wrong.';
}
