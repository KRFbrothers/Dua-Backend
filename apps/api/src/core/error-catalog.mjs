// Centralized plain-English user-facing error catalog and safe operator diagnostic logging for the Node API.
// Keep every user-facing message free of internal env var names, SQL migration paths, doc references,
// architecture jargon, and Hinglish copy.

export function geminiWaitText(seconds) {
  if (seconds < 60) {
    return `Please try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
  }
  if (seconds < 3600) {
    const minutes = Math.ceil(seconds / 60);
    return `Please try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
  }
  const totalMinutes = Math.ceil(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (!remMinutes) {
    return `Please try again in ${hours} ${hours === 1 ? 'hour' : 'hours'}.`;
  }
  return `Please try again in ${hours} ${hours === 1 ? 'hour' : 'hours'} and ${remMinutes} ${remMinutes === 1 ? 'minute' : 'minutes'}.`;
}

const GEMINI_STATUS_MESSAGES = Object.freeze({
  400: 'Gemini rejected the request. Please check your input or try again later.',
  401: 'Gemini authentication is not valid. Please try again later.',
  403: 'Gemini access is currently unavailable. Please try again later.',
  404: 'The selected Gemini model is currently unavailable. Please try again later.',
  429: 'Gemini is temporarily rate-limited. Please try again in a moment.',
  500: 'Gemini returned an internal error (HTTP 500). Please try again in a moment.',
  502: 'Gemini returned a gateway error (HTTP 502). Please try again in a moment.',
  503: 'Gemini is currently unavailable (HTTP 503). Please try again in a moment.',
  504: 'Gemini hit a request timeout (HTTP 504). Please try again in a moment.',
});

export function geminiUpstreamMessage(status, delaySeconds) {
  if (status === 429 && delaySeconds) {
    return `Gemini is temporarily rate-limited. ${geminiWaitText(delaySeconds)}`;
  }
  return GEMINI_STATUS_MESSAGES[status] || `Gemini request failed (HTTP ${status}). Please try again.`;
}

const IST_CLOCK = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
const IST_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });

/** Google's daily limit on the Gemini key, not Dua's own token limit. One line under 160 characters, or the app cuts it. */
export function geminiDailyLimit(reset, now) {
  const day = IST_DATE.format(reset) === IST_DATE.format(now) ? 'today' : 'tomorrow';
  // Intl puts a narrow no-break space before AM/PM.
  const time = IST_CLOCK.format(reset).replace(/\s/g, ' ');
  return `Google's daily limit for Gemini is used up. You can use it again ${day} at ${time} (India time).`;
}

export const API_ERRORS = Object.freeze({
  // Attachment validation
  attachmentSupportedHint: 'Choose JPEG, PNG, WebP, PDF, or a UTF-8 text/code file (TXT, CSV, MD, JSON, XML, YAML, LOG, source code).',
  attachmentTooMany: 'Maximum 3 attachments are allowed.',
  attachmentInvalid: 'Invalid attachment. Please select the file again.',
  attachmentTotalTooLarge: 'Total attachment size must be 2 MB or less.',
  attachmentInvalidEncoding: 'Invalid attachment encoding.',
  attachmentEmptyOrInvalid: 'Attachment is empty or invalid.',
  attachmentContentMismatch: 'The file content does not match the selected file type. Please select it again.',
  attachmentTextTooLarge: name => `Text file "${name}" is larger than 256 KB. Shorten it or split it.`,
  attachmentInvalidUtf8: name => `Text file "${name}" is not valid UTF-8. Save it as UTF-8 and retry.`,
  attachmentBinaryFile: name => `"${name}" looks like a binary file, not text.`,

  // Server fallbacks
  notFound: 'Not found.',
  requestTimeout: 'The request timed out. Please try again.',
  connectionFailed: 'The request failed. Please try again.',

  // Morning brief
  emptyBrief: 'Nothing is pending today. Your schedule is clear.',
  failedBrief: 'Unable to generate the morning brief right now.',

  // Feature configuration / migration errors
  imagineVideoStorageUnavailable: 'Video storage is not available right now. Please try again later.',
  messagePinningUnavailable: 'Message pinning is not available right now.',
  providerNotConfigured: providerName => `${providerName} is not available right now.`,

  // Gemini upstream helpers
  geminiWaitText,
  geminiUpstreamMessage,
  geminiDailyLimit,
});

/** Returns all static and representative formatted catalog strings for automated copy guardrail checks. */
export function apiErrorCatalogSamples() {
  return [
    API_ERRORS.attachmentSupportedHint,
    API_ERRORS.attachmentTooMany,
    API_ERRORS.attachmentInvalid,
    API_ERRORS.attachmentTotalTooLarge,
    API_ERRORS.attachmentInvalidEncoding,
    API_ERRORS.attachmentEmptyOrInvalid,
    API_ERRORS.attachmentContentMismatch,
    API_ERRORS.attachmentTextTooLarge('notes.txt'),
    API_ERRORS.attachmentInvalidUtf8('notes.txt'),
    API_ERRORS.attachmentBinaryFile('file.txt'),
    API_ERRORS.notFound,
    API_ERRORS.requestTimeout,
    API_ERRORS.connectionFailed,
    API_ERRORS.emptyBrief,
    API_ERRORS.failedBrief,
    API_ERRORS.imagineVideoStorageUnavailable,
    API_ERRORS.messagePinningUnavailable,
    API_ERRORS.providerNotConfigured('OpenAI'),
    ...Object.values(GEMINI_STATUS_MESSAGES),
    geminiUpstreamMessage(429, 45),
    geminiUpstreamMessage(429, 120),
    geminiUpstreamMessage(429, 3660),
    geminiUpstreamMessage(418),
    geminiDailyLimit(Date.UTC(2026, 11, 27, 8), Date.UTC(2026, 11, 26, 20)),
  ];
}

/**
 * Emits a safe server-side diagnostic log for configuration or migration failures.
 * Never pass raw provider bodies, API keys, prompts, or authorization headers.
 */
export function logConfigError({ code, envVars = [], migration = '', detail = '', logger = console.error } = {}) {
  const parts = [`[dua-config] code=${String(code || 'UNKNOWN_CONFIG_ERROR')}`];
  const vars = Array.isArray(envVars) ? envVars.filter(Boolean) : [];
  if (vars.length) parts.push(`env=${vars.join(',')}`);
  if (migration) parts.push(`migration=${migration}`);
  if (detail) parts.push(`detail=${detail}`);
  try {
    logger(parts.join(' '));
  } catch {
    // Logging must never block an error response.
  }
}
