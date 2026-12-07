import { describe, expect, it } from 'vitest';
import {
  CONSENT_COOKIE_DOMAIN,
  CONSENT_COOKIE_NAME,
  CONSENT_MAX_AGE_SECONDS,
  buildConsentCookie,
  clearConsentCookies,
  decodeConsentValue,
  encodeConsentValue,
  isExpired,
  newerConsent,
  normaliseConsent,
  readCookieValue,
  readSharedConsent,
  type ConsentState,
} from '../../src/lib/consent';

const decidedAt = Date.UTC(2026, 11, 7, 6, 0, 0); // 2026-12-07T06:00:00Z

function state(overrides: Partial<ConsentState> = {}): ConsentState {
  return {
    analytics: true,
    advertising: false,
    personalisation: false,
    timestamp: decidedAt,
    ...overrides,
  };
}

describe('consent value encoding', () => {
  it('round-trips a decision with a second-resolution timestamp', () => {
    const encoded = encodeConsentValue(state(), decidedAt);
    expect(encoded).toBe(`v1.a1.d0.p0.t${Math.floor(decidedAt / 1000)}`);
    expect(decodeConsentValue(encoded, decidedAt + 1000)).toEqual(state());
  });

  it('encodes denial as an explicit zeroed decision rather than an empty value', () => {
    const denied = state({ analytics: false });
    const encoded = encodeConsentValue(denied, decidedAt);
    expect(encoded.startsWith('v1.a0.d0.p0.t')).toBe(true);
    expect(decodeConsentValue(encoded, decidedAt)).toMatchObject({ analytics: false });
  });

  it('treats an absent or malformed value as no decision', () => {
    expect(decodeConsentValue(null)).toBeNull();
    expect(decodeConsentValue('')).toBeNull();
    expect(decodeConsentValue('v1.a1.d0')).toBeNull();
    expect(decodeConsentValue('v2.a1.d0.p0.t1')).toBeNull();
    expect(decodeConsentValue('{"analytics":true}')).toBeNull();
  });

  it('accepts the legacy letter cookie but dates it as older than any decision', () => {
    expect(decodeConsentValue('a')).toEqual({
      analytics: true,
      advertising: false,
      personalisation: false,
      timestamp: 0,
    });
    expect(decodeConsentValue('adp')?.advertising).toBe(true);
    expect(decodeConsentValue('z')).toBeNull();
  });

  it('expires a decision after the 180-day window', () => {
    const encoded = encodeConsentValue(state(), decidedAt);
    const justInside = decidedAt + (CONSENT_MAX_AGE_SECONDS - 60) * 1000;
    const justOutside = decidedAt + (CONSENT_MAX_AGE_SECONDS + 60) * 1000;
    expect(decodeConsentValue(encoded, justInside)).not.toBeNull();
    expect(decodeConsentValue(encoded, justOutside)).toBeNull();
  });

  it('never expires an undated legacy decision by timestamp', () => {
    expect(isExpired({ analytics: true, advertising: false, personalisation: false, timestamp: 0 })).toBe(false);
  });
});

describe('consent authority', () => {
  it('prefers the newer of two decisions', () => {
    const older = state({ analytics: false, timestamp: decidedAt });
    const newer = state({ analytics: true, timestamp: decidedAt + 60_000 });
    expect(newerConsent(older, newer)).toEqual(newer);
    expect(newerConsent(newer, older)).toEqual(newer);
  });

  it('falls back to whichever side has a decision', () => {
    expect(newerConsent(null, state())).toEqual(state());
    expect(newerConsent(state(), null)).toEqual(state());
    expect(newerConsent(null, null)).toBeNull();
  });

  it('lets a dated decision from another property beat an undated legacy one', () => {
    const legacy = decodeConsentValue('a');
    expect(newerConsent(legacy, state())).toEqual(state());
  });

  it('reads the shared cookie out of a document.cookie string', () => {
    const encoded = encodeConsentValue(state(), decidedAt);
    const cookieString = `theme=dark; ${CONSENT_COOKIE_NAME}=${encoded}; consent=ad`;
    expect(readCookieValue(cookieString, CONSENT_COOKIE_NAME)).toBe(encoded);
    expect(readSharedConsent(cookieString, decidedAt + 1000)?.analytics).toBe(true);
    expect(readSharedConsent('theme=dark', decidedAt)).toBeNull();
    expect(readSharedConsent(null, decidedAt)).toBeNull();
  });

  it('rejects a localStorage payload that has no analytics boolean', () => {
    expect(normaliseConsent(null)).toBeNull();
    expect(normaliseConsent({ advertising: true })).toBeNull();
    expect(normaliseConsent({ analytics: true, timestamp: 5 })).toEqual({
      analytics: true,
      advertising: false,
      personalisation: false,
      timestamp: 5,
    });
  });
});

describe('consent cookie attributes', () => {
  it('scopes the cookie to both properties for 180 days', () => {
    const cookie = buildConsentCookie(state());
    expect(cookie).toContain(`domain=${CONSENT_COOKIE_DOMAIN}`);
    expect(cookie).toContain('path=/');
    expect(cookie).toContain(`max-age=${CONSENT_MAX_AGE_SECONDS}`);
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Secure');
  });

  it('clears the shared cookie, any host-only copy and the retired cookie', () => {
    const cleared = clearConsentCookies();
    expect(cleared).toHaveLength(3);
    expect(cleared[0]).toContain(`domain=${CONSENT_COOKIE_DOMAIN}`);
    expect(cleared[0]).toContain('max-age=0');
    expect(cleared[2].startsWith('consent=;')).toBe(true);
  });
});
