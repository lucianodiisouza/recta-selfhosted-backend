/**
 * Short-lived, bounded in-memory cache of auth subject (firebaseUid) -> user row id/email.
 *
 * Almost every authenticated request resolves the caller's user row before checking household
 * membership. The mapping only changes when a user is created, relinked or deleted, so caching
 * it for a minute removes one round trip per request. Membership and roles are NOT cached: they
 * are read fresh on every request, so role changes and removals apply immediately.
 *
 * Per instance (the API runs as a single instance). Entries expire after TTL_MS and the oldest
 * entry is evicted past MAX_ENTRIES (same pattern as client-telemetry.service.ts).
 */
export interface CachedUserRef {
  id: string;
  email: string;
}

const TTL_MS = 60_000;
const MAX_ENTRIES = 5_000;

const bySubject = new Map<string, { ref: CachedUserRef; expiresAt: number }>();

export function getCachedUserRef(subject: string, now = Date.now()): CachedUserRef | undefined {
  const hit = bySubject.get(subject);
  if (!hit) return undefined;
  if (hit.expiresAt <= now) {
    bySubject.delete(subject);
    return undefined;
  }
  return hit.ref;
}

export function rememberUserRef(subject: string, ref: CachedUserRef, now = Date.now()): void {
  bySubject.delete(subject);
  bySubject.set(subject, { ref: { id: ref.id, email: ref.email }, expiresAt: now + TTL_MS });
  if (bySubject.size > MAX_ENTRIES) {
    const oldest = bySubject.keys().next().value;
    if (oldest !== undefined) bySubject.delete(oldest);
  }
}

/** Drop every subject that points at this user (account deleted or relinked to a new uid). */
export function forgetUserRef(userId: string): void {
  for (const [subject, entry] of bySubject) {
    if (entry.ref.id === userId) bySubject.delete(subject);
  }
}

/** Test helper. */
export function clearUserRefCache(): void {
  bySubject.clear();
}

export const USER_REF_CACHE_LIMITS = { TTL_MS, MAX_ENTRIES };
