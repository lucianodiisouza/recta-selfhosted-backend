import { z } from 'zod';
import { parseTrustProxy } from '../http/trust-proxy.js';

/**
 * Boolean env parser that treats "false"/"0"/"no"/"off"/"" as false. `z.coerce.boolean()`
 * is unsafe here: it does Boolean(string), so any non-empty value (even "false") is true.
 */
const booleanFromEnv = (defaultValue: boolean) =>
  z.preprocess((v) => {
    if (typeof v === 'string') {
      const s = v.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(s)) return true;
      if (['false', '0', 'no', 'off', ''].includes(s)) return false;
    }
    return v;
  }, z.boolean().default(defaultValue));

const envSchema = z.object({
  // Database
  DATABASE_URL: z.string().url(),

  // Firebase (either file path or individual credentials)
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
  FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_CLIENT_EMAIL: z.string().email().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),

  // Auth mode (see ADR-0004 in the iOS repo):
  // - 'firebase' (default, official deploy): verify Firebase ID tokens.
  // - 'local' (self-host without Firebase): backend issues/verifies its own JWTs
  //   for email/password auth. Requires AUTH_JWT_SECRET.
  AUTH_MODE: z.enum(['firebase', 'local']).default('firebase'),
  // Secret for signing local-mode JWTs (HS256). Required when AUTH_MODE=local.
  AUTH_JWT_SECRET: z.string().min(32).optional(),
  // Local-mode access token lifetime, in hours (default 720h = 30 days).
  AUTH_TOKEN_TTL_HOURS: z.coerce.number().positive().default(720),
  // Whether local-mode auth requires a verified email. Self-host often has no mail
  // sender, so this defaults to false (unverified users can sign in).
  AUTH_REQUIRE_EMAIL_VERIFICATION: booleanFromEnv(false),
  // Public web API key of the backend's own Firebase project, advertised to clients via
  // GET /auth/config so a self-hosted 'firebase' backend can hand the app its credentials.
  AUTH_FIREBASE_WEB_API_KEY: z.string().optional(),

  // Database pool (one small instance: a few connections are enough)
  DB_POOL_MAX: z.coerce.number().int().positive().default(5),
  // Server-side statement_timeout for app connections, in ms (0 disables it)
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(30_000),

  // Server
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // Rate limiting
  // Higher limits for development to avoid issues during development
  RATE_LIMIT_MAX: z.coerce.number().default(process.env.NODE_ENV === 'development' ? 500 : 100),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(60000),
  // Which proxies may set X-Forwarded-For (request.ip / rate-limit bucket).
  // Unset/false: trust nobody, use the socket address. A hop count (e.g. "1"
  // behind one reverse proxy) or a comma-separated list of proxy IPs/CIDRs.
  // Bare "true" (trust any XFF) is rejected at startup. See trust-proxy.ts.
  TRUST_PROXY: z.string().optional(),

  // Swagger Documentation (optional - if not set, Swagger is unprotected)
  SWAGGER_USERNAME: z.string().optional(),
  SWAGGER_PASSWORD: z.string().optional(),

  // First run - run migrations automatically on startup (optional)
  FIRST_RUN: z.coerce.boolean().optional(),
  // Run `prisma migrate deploy` when the web process boots. Unset keeps the historical default
  // (on in production or when FIRST_RUN=true). The official Railway deploy starts with
  // --skip-migrations instead, because migrations run as the pre-deploy command (railway.json).
  MIGRATE_ON_BOOT: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    booleanFromEnv(false).optional()
  ),
  
  // CORS - Allowed origins (comma-separated list)
  // In production, specify allowed frontend URLs
  // Example: "https://recta.app,https://www.recta.app,http://localhost:5173"
  ALLOWED_ORIGINS: z.string().optional(),

  // Remote MCP + OAuth (EPIC-MCP, backend/docs/epics/EPIC-MCP-remoto.md).
  // Public base URL of this API: OAuth issuer and the MCP resource (<PUBLIC_API_URL>/mcp).
  PUBLIC_API_URL: z.string().url().default('https://api.recta.app'),
  // Public base URL of the web app: hosts the OAuth consent page (<PUBLIC_WEB_URL>/oauth/authorize).
  PUBLIC_WEB_URL: z.string().url().default('https://www.recta.app'),
  // Turns /mcp, /oauth/* and /.well-known/oauth-* on. Off until launch.
  MCP_ENABLED: booleanFromEnv(false),
  // Requests per window for one MCP connection (bucket separate from the apps' own limit).
  MCP_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
});

function validateEnv() {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error('❌ Invalid environment variables:');
    const fieldErrors = parsed.error.flatten().fieldErrors;
    console.error(JSON.stringify(fieldErrors, null, 2));
    console.error('\n📝 Missing or invalid variables:');
    Object.entries(fieldErrors).forEach(([field, errors]) => {
      console.error(`  - ${field}: ${errors?.join(', ') || 'invalid'}`);
    });
    console.error('\n💡 Please check your environment variables configuration.');
    process.exit(1);
  }

  // Validate Firebase credentials are provided (either file or individual)
  // NOTE: This validation is deferred - we don't fail startup if Firebase is missing
  // The health check should work even without Firebase
  const env = parsed.data;

  // Local auth mode: a strong JWT secret is mandatory (fail fast — no insecure default).
  if (env.AUTH_MODE === 'local' && !env.AUTH_JWT_SECRET) {
    console.error('❌ AUTH_MODE=local requires AUTH_JWT_SECRET (min 32 chars).');
    console.error('   Generate one, e.g.: openssl rand -base64 48');
    process.exit(1);
  }

  // TRUST_PROXY must parse to a safe value; an arbitrary XFF must never be trusted.
  try {
    parseTrustProxy(env.TRUST_PROXY);
  } catch (error) {
    console.error(`❌ Invalid TRUST_PROXY: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  // Only validate Firebase in production or if explicitly required
  // In Railway, we want the server to start even if Firebase config is missing initially
  if (env.NODE_ENV === 'production' && env.AUTH_MODE === 'firebase') {
    const hasCredentialsFile = !!env.GOOGLE_APPLICATION_CREDENTIALS;
    const hasIndividualCredentials =
      env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY;

    if (!hasCredentialsFile && !hasIndividualCredentials) {
      console.warn('⚠️  Firebase credentials not provided - some features may not work');
      console.warn('   Provide GOOGLE_APPLICATION_CREDENTIALS or all of FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY');
      // Don't exit - allow server to start for health checks
    }
  }

  return env;
}

export const env = validateEnv();

/** Parsed TRUST_PROXY for Fastify's trustProxy option (validated in validateEnv). */
export const trustProxy = parseTrustProxy(env.TRUST_PROXY);

export const isProduction = env.NODE_ENV === 'production';
export const isDevelopment = env.NODE_ENV === 'development';
export const isTest = env.NODE_ENV === 'test';

/**
 * Whether error responses may include stacks / internal messages. Also checks Railway's
 * own environment name so a misconfigured NODE_ENV on a production deploy can't leak them.
 */
export const exposeErrorDetails =
  !isProduction && process.env.RAILWAY_ENVIRONMENT_NAME !== 'production';



