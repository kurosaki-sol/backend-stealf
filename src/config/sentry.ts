import * as Sentry from '@sentry/node';

const dsn = process.env.SENTRY_DSN;

// Solana base58 addresses are 32-44 chars long. They appear in URL path
// segments, query params, and request/response bodies. Sentry will happily
// forward them as-is, which would let Sentry (a third-party service) build a
// correlation between a user's authenticated error report and a stealth
// wallet address in the same event. We scrub any base58-shaped token from
// user-controlled surfaces before the event leaves the process.
const SOLANA_ADDRESS_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
const SCRUB_PLACEHOLDER = '[wallet-redacted]';

function scrubAddresses(value: string): string {
  return value.replace(SOLANA_ADDRESS_RE, SCRUB_PLACEHOLDER);
}

function scrubAny(value: unknown): unknown {
  if (typeof value === 'string') {
    return scrubAddresses(value);
  }
  if (Array.isArray(value)) {
    return value.map(scrubAny);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubAny(v);
    }
    return out;
  }
  return value;
}

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV || 'production',
    tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.2 : 1.0,
    // Never forward a Sentry user identity: the product guarantees the
    // stealth side is uncorrelated with mongoUserId / email / subOrgId, and
    // a Sentry `user` field would defeat that guarantee the moment a stealth
    // transaction error is captured.
    sendDefaultPii: false,
    beforeSend(event) {
      // Scrub sensitive headers
      if (event.request?.headers) {
        delete event.request.headers['authorization'];
        delete event.request.headers['cookie'];
        delete event.request.headers['x-preauth-token'];
      }

      // Scrub base58-shaped wallet addresses from URL, query string and body.
      if (event.request?.url) {
        event.request.url = scrubAddresses(event.request.url);
      }
      if (event.request?.query_string) {
        event.request.query_string = typeof event.request.query_string === 'string'
          ? scrubAddresses(event.request.query_string)
          : (scrubAny(event.request.query_string) as typeof event.request.query_string);
      }
      if (event.request?.data !== undefined) {
        event.request.data = scrubAny(event.request.data);
      }

      // Drop any user identity that may have been attached via a stray
      // setUser call — we never want Sentry to link a user id to a stealth
      // wallet surfaced elsewhere in the same event.
      if (event.user) {
        delete event.user;
      }

      // Scrub breadcrumb messages/data (url, http.url, request bodies).
      if (Array.isArray(event.breadcrumbs)) {
        event.breadcrumbs = event.breadcrumbs.map((crumb) => {
          if (crumb.message) {
            crumb.message = scrubAddresses(crumb.message);
          }
          if (crumb.data) {
            crumb.data = scrubAny(crumb.data) as typeof crumb.data;
          }
          return crumb;
        });
      }

      return event;
    },
  });
}

export { Sentry };
export const sentryEnabled = !!dsn;
