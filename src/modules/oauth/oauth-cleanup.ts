import { prisma } from '../../shared/db/prisma.js';

/** Revoked or expired tokens are kept this long (reuse detection, audit) before deletion. */
export const OAUTH_RETENTION_DAYS = 30;

/** Registered clients nobody ever connected with are deleted after this many days. */
export const UNUSED_CLIENT_RETENTION_DAYS = 7;

/**
 * Housekeeping for the OAuth tables: authorization codes past expiry (10 min lifetime), tokens
 * expired or revoked more than OAUTH_RETENTION_DAYS ago, connections revoked more than
 * OAUTH_RETENTION_DAYS ago, and registered clients never used and without connections after
 * UNUSED_CLIENT_RETENTION_DAYS (registration needs no login, so these would pile up).
 */
export async function cleanupExpiredOAuthRecords(now: Date = new Date()) {
  const cutoff = new Date(now.getTime() - OAUTH_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const codes = await prisma.oAuthCode.deleteMany({ where: { expiresAt: { lt: now } } });
  const tokens = await prisma.oAuthToken.deleteMany({
    where: { OR: [{ expiresAt: { lt: cutoff } }, { revokedAt: { lt: cutoff } }] },
  });
  const grants = await prisma.oAuthGrant.deleteMany({ where: { revokedAt: { lt: cutoff } } });
  const clientCutoff = new Date(now.getTime() - UNUSED_CLIENT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const clients = await prisma.oAuthClient.deleteMany({
    where: { createdAt: { lt: clientCutoff }, lastUsedAt: null, grants: { none: {} } },
  });
  return { codes: codes.count, tokens: tokens.count, grants: grants.count, clients: clients.count };
}
