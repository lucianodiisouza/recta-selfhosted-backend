/**
 * Client telemetry headers sent by the apps on every request:
 *
 *   X-Client-Platform: ios | android | web | mcp (remote MCP connections)
 *   X-App-Version:     1.0.0
 *   X-App-Build:       7
 *
 * Everything here is pure (no I/O) so parsing and the write-throttle decision can be
 * unit tested. Header values are untrusted: anything outside the whitelist / charset /
 * length limits is dropped (treated as absent), never truncated or stored as-is.
 */

export const CLIENT_PLATFORM_HEADER = 'x-client-platform';
export const APP_VERSION_HEADER = 'x-app-version';
export const APP_BUILD_HEADER = 'x-app-build';

/** Header names as advertised to CORS (browsers compare case-insensitively). */
export const CLIENT_TELEMETRY_HEADERS = ['X-Client-Platform', 'X-App-Version', 'X-App-Build'];

export const CLIENT_PLATFORMS = ['ios', 'android', 'web', 'mcp'] as const;
export type ClientPlatform = (typeof CLIENT_PLATFORMS)[number];

/** Column limits (users.last_app_version VARCHAR(32), users.last_app_build VARCHAR(16)). */
export const APP_VERSION_MAX_LENGTH = 32;
export const APP_BUILD_MAX_LENGTH = 16;

/** Persist at most once per this window unless a reported value changes. */
export const CLIENT_SEEN_THROTTLE_MS = 60 * 60 * 1000;

export interface ClientInfo {
  platform: ClientPlatform | null;
  appVersion: string | null;
  appBuild: string | null;
}

/** What was last persisted (or is known to be persisted) for a user. */
export interface ClientSeenState extends ClientInfo {
  seenAt: Date | null;
}

type HeaderValue = string | string[] | undefined;

// Semver-ish: 1.0.0, 1.2.3-beta.1, 2.0.0+45. Must start with a digit.
const APP_VERSION_PATTERN = /^[0-9][0-9A-Za-z.+_-]*$/;
// Build numbers: 7, 20260924, 1.0.7
const APP_BUILD_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;

function firstHeaderValue(value: HeaderValue): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

function sanitizeToken(value: HeaderValue, pattern: RegExp, maxLength: number): string | null {
  const v = firstHeaderValue(value);
  if (v === null || v.length > maxLength || !pattern.test(v)) return null;
  return v;
}

export function parseClientPlatform(value: HeaderValue): ClientPlatform | null {
  const v = firstHeaderValue(value)?.toLowerCase();
  return v && (CLIENT_PLATFORMS as readonly string[]).includes(v) ? (v as ClientPlatform) : null;
}

/** Parse and sanitize the telemetry headers. Invalid or missing values come back as null. */
export function parseClientInfo(headers: Record<string, HeaderValue>): ClientInfo {
  return {
    platform: parseClientPlatform(headers[CLIENT_PLATFORM_HEADER]),
    appVersion: sanitizeToken(headers[APP_VERSION_HEADER], APP_VERSION_PATTERN, APP_VERSION_MAX_LENGTH),
    appBuild: sanitizeToken(headers[APP_BUILD_HEADER], APP_BUILD_PATTERN, APP_BUILD_MAX_LENGTH),
  };
}

export function hasClientInfo(info: ClientInfo): boolean {
  return info.platform !== null || info.appVersion !== null || info.appBuild !== null;
}

/**
 * Merge a request's info over the known state. Absent (null) values keep what is known:
 * a request without headers doesn't erase the last platform/version the user was seen on.
 */
export function mergeClientInfo(prev: ClientInfo | null | undefined, next: ClientInfo): ClientInfo {
  return {
    platform: next.platform ?? prev?.platform ?? null,
    appVersion: next.appVersion ?? prev?.appVersion ?? null,
    appBuild: next.appBuild ?? prev?.appBuild ?? null,
  };
}

/**
 * Whether this request should write the last-seen fields: on first sight, when a reported
 * value differs from the known one, or when the last write is older than the throttle window.
 */
export function shouldRecordClientSeen(
  prev: ClientSeenState | null | undefined,
  next: ClientInfo,
  now: Date,
  throttleMs: number = CLIENT_SEEN_THROTTLE_MS
): boolean {
  if (!prev || !prev.seenAt) return true;

  const changed =
    (next.platform !== null && next.platform !== prev.platform) ||
    (next.appVersion !== null && next.appVersion !== prev.appVersion) ||
    (next.appBuild !== null && next.appBuild !== prev.appBuild);
  if (changed) return true;

  return now.getTime() - prev.seenAt.getTime() >= throttleMs;
}

/** Compact tag for request logs, e.g. "ios/1.0.0(7)". Undefined when nothing was sent. */
export function formatClientTag(info: ClientInfo): string | undefined {
  if (!hasClientInfo(info)) return undefined;
  const build = info.appBuild ? `(${info.appBuild})` : '';
  return `${info.platform ?? 'unknown'}/${info.appVersion ?? '?'}${build}`;
}
