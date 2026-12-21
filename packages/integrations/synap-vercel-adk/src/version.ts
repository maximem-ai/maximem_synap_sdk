// Single source of truth for the SDK version string.
// Keep in sync with package.json "version" — surfaced in the User-Agent header
// and in ContextAssembledEvent.sdk_version for server-side audit correlation.
export const SDK_VERSION = '1.0.0';

/** The integration name and version, as every request's User-Agent carries it. */
export const USER_AGENT = `@maximem/synap-vercel-adk/${SDK_VERSION}`;
