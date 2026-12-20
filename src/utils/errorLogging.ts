export type AppErrorCategory =
  | 'invalid_credentials'
  | 'email_in_use'
  | 'weak_password'
  | 'permission_denied'
  | 'unauthenticated'
  | 'not_found'
  | 'unavailable'
  | 'timeout'
  | 'network'
  | 'validation'
  | 'unknown';

export interface AppErrorDiagnostic {
  category: AppErrorCategory;
  timestamp: string;
}

function getStringField(error: unknown, field: string): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  try {
    const value = (error as Record<string, unknown>)[field];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  } catch {
    // An opaque error may expose a throwing getter.
    return undefined;
  }
}

function getErrorCode(error: unknown): string | undefined {
  return getStringField(error, 'code');
}

function getErrorName(error: unknown): string | undefined {
  return getStringField(error, 'name');
}

function getRawErrorMessage(error: unknown): string | undefined {
  if (typeof error === 'string' && error.trim()) return error.trim();
  return getStringField(error, 'message');
}

function normalizedErrorText(error: unknown): string {
  return [getErrorCode(error), getErrorName(error), getRawErrorMessage(error)]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

export function classifyError(error: unknown): AppErrorCategory {
  const code = (getErrorCode(error) ?? '').toLowerCase();
  const text = normalizedErrorText(error);

  if (
    code.includes('auth/invalid-credential') ||
    code.includes('auth/wrong-password') ||
    code.includes('auth/user-not-found') ||
    code.includes('auth/invalid-email') ||
    text.includes('invalid credential')
  ) {
    return 'invalid_credentials';
  }
  if (code.includes('auth/email-already-in-use')) {
    return 'email_in_use';
  }
  if (code.includes('auth/weak-password')) {
    return 'weak_password';
  }
  if (
    code.includes('permission-denied') ||
    code.includes('permission_denied') ||
    text.includes('permission_denied') ||
    text.includes('permission-denied')
  ) {
    return 'permission_denied';
  }
  if (
    code.includes('unauthenticated') ||
    code.includes('auth/user-token-expired') ||
    code.includes('auth/invalid-user-token') ||
    text.includes('unauthenticated') ||
    text.includes('not signed in')
  ) {
    return 'unauthenticated';
  }
  if (code.includes('not-found') || text.includes('not-found')) {
    return 'not_found';
  }
  if (code.includes('unavailable') || text.includes('unavailable')) {
    return 'unavailable';
  }
  if (
    code.includes('deadline-exceeded') ||
    code.includes('timeout') ||
    text.includes('deadline-exceeded') ||
    text.includes('timed out')
  ) {
    return 'timeout';
  }
  if (
    text.includes('network-request-failed') ||
    text.includes('network request failed') ||
    text.includes('failed to fetch')
  ) {
    return 'network';
  }
  if (
    code.includes('invalid-argument') ||
    text.includes('validation') ||
    text.includes('required') ||
    text.includes('must be') ||
    text.includes('empty')
  ) {
    return 'validation';
  }
  return 'unknown';
}

// Keep these local repository prompts in sync with config/inputLimits.
// Classification can be triggered by untrusted text, so never echo it.
const VALIDATION_PROMPTS = [
  'Message text is empty. Write something before sending.',
  'Message text must be 2000 characters or fewer.',
  'Report details must be 2000 characters or fewer.',
];

export function getSafeErrorMessage(error: unknown): string {
  switch (classifyError(error)) {
    case 'invalid_credentials':
      return 'Email or password is incorrect.';
    case 'email_in_use':
      return 'An account already exists for that email.';
    case 'weak_password':
      return 'Please use a stronger password.';
    case 'permission_denied':
      return 'You do not have permission to do that.';
    case 'unauthenticated':
      return 'Please sign in again.';
    case 'not_found':
      return 'That item could not be found.';
    case 'unavailable':
      return 'Service is temporarily unavailable. Please try again.';
    case 'timeout':
      return 'The request timed out. Please try again.';
    case 'network':
      return 'Network connection failed. Please check your connection.';
    case 'validation': {
      const message = getRawErrorMessage(error);
      const prompt = VALIDATION_PROMPTS.find((value) => value === message);
      if (prompt) return prompt;
      return 'Please check the entered information.';
    }
    case 'unknown':
      return 'Something went wrong. Please try again.';
  }
}

// Preserve the caller signature without traversing optional untrusted data.
export function getDeveloperDiagnostic(
  error: unknown,
  _context?: string,
  _metadata?: Record<string, unknown>,
): AppErrorDiagnostic {
  return {
    category: classifyError(error),
    timestamp: new Date().toISOString(),
  };
}

export function logAppError(
  context: string,
  error: unknown,
  metadata?: Record<string, unknown>,
): AppErrorDiagnostic {
  const diagnostic = getDeveloperDiagnostic(error, context, metadata);
  if (__DEV__) {
    console.warn('[Pairchi:error]', {
      category: diagnostic.category,
      timestamp: diagnostic.timestamp,
    });
  }
  return diagnostic;
}
