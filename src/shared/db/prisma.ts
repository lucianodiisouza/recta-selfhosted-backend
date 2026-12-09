import { PrismaClient } from '../../generated/prisma/client.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { env, isDevelopment } from '../config/env.js';

declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined;
}

/**
 * Postgres session time zone. The app runs with TZ=America/Sao_Paulo (see index.ts) and the
 * database should agree. Prisma itself does not depend on it (it writes timestamps in UTC and
 * DATE columns as plain dates), but raw SQL that touches timestamptz or now() does. It is set
 * per connection through the startup `options`, so every pooled connection gets it (a one-off
 * `SET timezone` only ever reached the single connection that happened to run it).
 */
export const DB_SESSION_TIME_ZONE = 'America/Sao_Paulo';

/** Pool sizing for a single small instance: a handful of connections is plenty. */
export function poolConfig(databaseUrl: string) {
  return {
    connectionString: databaseUrl,
    max: env.DB_POOL_MAX,
    // Fail fast when the database is unreachable instead of hanging the request.
    connectionTimeoutMillis: 10_000,
    // Close idle connections so an idle API does not hold Postgres backends (and their RAM).
    idleTimeoutMillis: 60_000,
    // Idle pooled connections must not keep short-lived processes (cron job, scripts, tests)
    // alive; the HTTP server keeps its own event loop busy anyway.
    allowExitOnIdle: true,
    // Server-side guard against runaway queries; also sets the session time zone.
    options: `-c timezone=${DB_SESSION_TIME_ZONE} -c statement_timeout=${env.DB_STATEMENT_TIMEOUT_MS}`,
  };
}

function createPrismaClient(): PrismaClient {
  const pool = new Pool(poolConfig(env.DATABASE_URL));
  
  const adapter = new PrismaPg(pool);
  
  const client = new PrismaClient({
    adapter,
    log: isDevelopment ? ['query', 'error', 'warn'] : ['error'],
  });

  return client;
}

// Prevent multiple instances in development (hot reloading)
export const prisma = globalThis.__prisma ?? createPrismaClient();

if (isDevelopment) {
  globalThis.__prisma = prisma;
}

export async function connectDatabase(): Promise<void> {
  try {
    await prisma.$connect();
    console.log(`✅ Database connected (timezone: ${DB_SESSION_TIME_ZONE})`);
  } catch (error) {
    console.error('❌ Database connection failed:', error);
    // Don't exit - allow server to start for health checks
    throw error;
  }
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
  console.log('📴 Database disconnected');
}





