// An external error can copy a prefix or mutate Error.message. Only show the
// date formatted here for the exact error instance returned to the caller.
const notices = new WeakMap<object, string>();

export function makeRetryLimitError(code: unknown, retryAt: unknown): Error | undefined {
  if (
    code !== 'functions/resource-exhausted' ||
    typeof retryAt !== 'number' ||
    !Number.isSafeInteger(retryAt) ||
    retryAt <= 0
  )
    return undefined;
  const date = new Date(retryAt);
  if (!Number.isFinite(date.getTime())) return undefined;
  const notice = 'Limit reached. Retry after ' + date.toLocaleString();
  const error = new Error(notice);
  notices.set(error, notice);
  return error;
}

export function getRetryLimitMessage(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? notices.get(error) : undefined;
}
