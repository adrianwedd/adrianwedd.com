/**
 * Cross-property consent state, shared by adrianwedd.com and cv.adrianwedd.com.
 *
 * One decision, one cookie, two properties:
 *
 *   cookie  adrianwedd_consent
 *   value   v1.a{0|1}.d{0|1}.p{0|1}.t{unix seconds}
 *   domain  .adrianwedd.com   path /   SameSite=Lax   Secure   max-age 180 days
 *
 * The cookie is the transport between properties; localStorage remains the
 * per-browser store (theme, visitor memory, and consent when cookies are
 * blocked). The newer of the two decisions wins, and a legacy `consent=a…`
 * host-only cookie is superseded by the versioned one.
 *
 * Everything here is pure: callers pass cookie strings in, so the rules can be
 * unit-tested without a DOM.
 */

export type ConsentState = {
  analytics: boolean;
  advertising: boolean;
  personalisation: boolean;
  timestamp: number;
};

/** Categories in the order they appear in the encoded value. */
export const CONSENT_CATEGORIES = ['analytics', 'advertising', 'personalisation'] as const;

export const CONSENT_STORAGE_KEY = 'adrianwedd_consent';
export const CONSENT_COOKIE_NAME = 'adrianwedd_consent';
export const CONSENT_COOKIE_DOMAIN = '.adrianwedd.com';
export const CONSENT_MAX_AGE_SECONDS = 60 * 60 * 24 * 180; // 180 days

const VALUE_VERSION = 'v1';
const LEGACY_COOKIE_NAME = 'consent';
const LEGACY_ORDER = ['a', 'd', 'p'] as const;

/** Parse a localStorage-shaped consent object, rejecting anything malformed. */
export function normaliseConsent(input: unknown): ConsentState | null {
  if (!input || typeof input !== 'object') return null;
  const record = input as Record<string, unknown>;
  if (typeof record.analytics !== 'boolean') return null;
  return {
    analytics: record.analytics,
    advertising: record.advertising === true,
    personalisation: record.personalisation === true,
    timestamp: typeof record.timestamp === 'number' ? record.timestamp : Date.now(),
  };
}

export function encodeConsentValue(state: ConsentState, decidedAtMs: number = Date.now()): string {
  const flag = (value: boolean) => (value ? 1 : 0);
  return [
    VALUE_VERSION,
    `a${flag(state.analytics)}`,
    `d${flag(state.advertising)}`,
    `p${flag(state.personalisation)}`,
    `t${Math.floor(decidedAtMs / 1000)}`,
  ].join('.');
}

/** Decode a versioned value or a legacy letter cookie. Returns null when absent, malformed or expired. */
export function decodeConsentValue(raw: string | null | undefined, nowMs: number = Date.now()): ConsentState | null {
  if (!raw) return null;

  const versioned = /^v1\.a([01])\.d([01])\.p([01])\.t(\d+)$/.exec(raw);
  if (versioned) {
    const decidedAtMs = Number.parseInt(versioned[4], 10) * 1000;
    const state: ConsentState = {
      analytics: versioned[1] === '1',
      advertising: versioned[2] === '1',
      personalisation: versioned[3] === '1',
      timestamp: decidedAtMs,
    };
    return isExpired(state, nowMs) ? null : state;
  }

  // Legacy: letters for the granted categories, no version and no timestamp.
  const letters = raw.split('');
  if (letters.length <= LEGACY_ORDER.length && letters.every((letter) => LEGACY_ORDER.some((k) => k === letter))) {
    return {
      analytics: letters.includes('a'),
      advertising: letters.includes('d'),
      personalisation: letters.includes('p'),
      // Undated: older than any decision that carries a timestamp.
      timestamp: 0,
    };
  }

  return null;
}

export function isExpired(state: ConsentState, nowMs: number = Date.now()): boolean {
  if (!state.timestamp) return false; // legacy decision: expiry is the cookie's job
  return nowMs - state.timestamp > CONSENT_MAX_AGE_SECONDS * 1000;
}

/** The newer decision wins; undated (legacy) decisions lose to any dated one. */
export function newerConsent(a: ConsentState | null, b: ConsentState | null): ConsentState | null {
  if (!a) return b;
  if (!b) return a;
  return b.timestamp > a.timestamp ? b : a;
}

/** Read a cookie value from a document.cookie string (or a Cookie header). */
export function readCookieValue(cookieString: string | null | undefined, name: string): string | null {
  if (!cookieString) return null;
  for (const pair of cookieString.split(';')) {
    const trimmed = pair.trim();
    const index = trimmed.indexOf('=');
    if (index === -1) continue;
    if (trimmed.slice(0, index) === name) return trimmed.slice(index + 1);
  }
  return null;
}

/** The shared decision carried between properties, if any. */
export function readSharedConsent(
  cookieString: string | null | undefined,
  nowMs: number = Date.now(),
): ConsentState | null {
  return decodeConsentValue(readCookieValue(cookieString, CONSENT_COOKIE_NAME), nowMs);
}

/** Build the Set-Cookie string for a decision. */
export function buildConsentCookie(state: ConsentState, options: { secure?: boolean } = {}): string {
  const attributes = [
    `${CONSENT_COOKIE_NAME}=${encodeConsentValue(state)}`,
    'path=/',
    `domain=${CONSENT_COOKIE_DOMAIN}`,
    `max-age=${CONSENT_MAX_AGE_SECONDS}`,
    'SameSite=Lax',
  ];
  if (options.secure !== false) attributes.push('Secure');
  return attributes.join('; ');
}

/** Expire both the shared cookie and the retired host-only `consent` cookie. */
export function clearConsentCookies(options: { secure?: boolean } = {}): string[] {
  const secure = options.secure !== false ? '; Secure' : '';
  return [
    `${CONSENT_COOKIE_NAME}=; path=/; domain=${CONSENT_COOKIE_DOMAIN}; max-age=0; SameSite=Lax${secure}`,
    `${CONSENT_COOKIE_NAME}=; path=/; max-age=0; SameSite=Lax${secure}`,
    `${LEGACY_COOKIE_NAME}=; path=/; max-age=0; SameSite=Lax${secure}`,
  ];
}
