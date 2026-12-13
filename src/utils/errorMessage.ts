import { getSafeErrorMessage } from './errorLogging';

/**
 * Returns a safe, human-readable message for an unknown error value.
 * Never stringifies arbitrary objects (they may carry config or internals);
 * anything that is not an Error-with-message or a string becomes the fallback.
 */
export function getErrorMessage(error: unknown, fallback?: string): string {
  if (error instanceof Error && /^Limit reached\. Retry after [0-9/:, .APM-]+$/.test(error.message))
    return error.message;
  const message = getSafeErrorMessage(error);
  return message || fallback || 'Something went wrong.';
}
