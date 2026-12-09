import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../db/prisma.js';
import {
  CLIENT_SEEN_THROTTLE_MS,
  mergeClientInfo,
  shouldRecordClientSeen,
  type ClientInfo,
  type ClientSeenState,
} from '../http/client-telemetry.js';

/**
 * Per-instance memory of what was last written per auth subject, so the common case
 * (same app, same version, seen < 1h ago) costs no database round trip at all.
 * Bounded: the oldest entry is evicted past MAX_ENTRIES.
 */
const MAX_ENTRIES = 10_000;
const lastSeenBySubject = new Map<string, ClientSeenState>();

function remember(subject: string, state: ClientSeenState): void {
  lastSeenBySubject.delete(subject);
  lastSeenBySubject.set(subject, state);
  if (lastSeenBySubject.size > MAX_ENTRIES) {
    const oldest = lastSeenBySubject.keys().next().value;
    if (oldest !== undefined) lastSeenBySubject.delete(oldest);
  }
}

/**
 * Record the client platform/version/build a user was last seen with. Fire-and-forget:
 * returns immediately, never throws, never delays the request.
 *
 * The UPDATE repeats the throttle condition against the stored row, so several API
 * instances (each with their own memory) still write at most once per hour per user
 * unless a value changed. It is raw SQL on purpose: it must not bump users.updated_at,
 * which the API exposes as the profile's modification time.
 */
export function recordClientSeen(
  firebaseUid: string,
  info: ClientInfo,
  log?: FastifyBaseLogger,
  now: Date = new Date()
): void {
  try {
    const prev = lastSeenBySubject.get(firebaseUid);
    if (!shouldRecordClientSeen(prev, info, now)) return;

    // Optimistic: concurrent requests from the same user skip while this write is in flight.
    remember(firebaseUid, { ...mergeClientInfo(prev, info), seenAt: now });

    // ISO strings with an explicit Z: the pg adapter formats Date params without a zone,
    // which ::timestamptz would read in the session time zone (set to America/Sao_Paulo).
    const seenAt = now.toISOString();
    const staleBefore = new Date(now.getTime() - CLIENT_SEEN_THROTTLE_MS).toISOString();
    const { platform, appVersion, appBuild } = info;

    prisma.$executeRaw`
      UPDATE "users" SET
        "last_client_platform" = COALESCE(${platform}::varchar, "last_client_platform"),
        "last_app_version"     = COALESCE(${appVersion}::varchar, "last_app_version"),
        "last_app_build"       = COALESCE(${appBuild}::varchar, "last_app_build"),
        "last_seen_at"         = ${seenAt}::timestamptz
      WHERE "firebase_uid" = ${firebaseUid}
        AND (
          "last_seen_at" IS NULL
          OR "last_seen_at" <= ${staleBefore}::timestamptz
          OR (${platform}::varchar IS NOT NULL AND "last_client_platform" IS DISTINCT FROM ${platform}::varchar)
          OR (${appVersion}::varchar IS NOT NULL AND "last_app_version" IS DISTINCT FROM ${appVersion}::varchar)
          OR (${appBuild}::varchar IS NOT NULL AND "last_app_build" IS DISTINCT FROM ${appBuild}::varchar)
        )
    `.catch((error: unknown) => {
      // Forget the optimistic entry so a later request retries.
      lastSeenBySubject.delete(firebaseUid);
      log?.warn({ err: error }, 'Failed to record client telemetry');
    });
  } catch (error) {
    log?.warn({ err: error }, 'Failed to record client telemetry');
  }
}

