import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { authMiddleware, getAuthUser } from '../../shared/middleware/auth.middleware.js';
import {
  getUserByFirebaseUid,
  getUserHouseholds,
} from '../../shared/middleware/authorization.middleware.js';
import { getOrCreatePersonalHousehold } from '../households/households.service.js';
import { processReferralCode } from '../users/referrals.service.js';
import { prisma } from '../../shared/db/prisma.js';
import { env } from '../../shared/config/env.js';
import { hashPassword, verifyPassword, signJwt } from '../../shared/auth/local-auth.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
} from '../../shared/errors/index.js';

export async function authRoutes(app: FastifyInstance) {
  registerAuthConfigRoute(app);
  registerLocalAuthRoutes(app);

  /**
   * GET /auth/me
   * Get current user info
   * Returns user's households (if any)
   */
  app.get(
    '/me',
    {
      schema: {
        description: 'Get current authenticated user info',
        tags: ['Auth'],
        security: [{ bearerAuth: [] }],
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: {
                type: 'object',
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  email: { type: 'string', format: 'email' },
                  firebaseUid: { type: 'string' },
                  createdAt: { type: 'string', format: 'date-time' },
                  households: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', format: 'uuid' },
                        name: { type: 'string' },
                        role: { type: 'string' },
                        joinedAt: { type: 'string', format: 'date-time' },
                        createdAt: { type: 'string', format: 'date-time' },
                        updatedAt: { type: 'string', format: 'date-time' },
                      },
                      // IMPORTANT: without declaring properties (or allowing additionalProperties),
                      // Fastify's serializer may strip fields and return `{}` objects.
                      additionalProperties: true,
                    },
                  },
                },
              },
            },
          },
          401: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              error: { type: 'string' },
            },
          },
        },
      },
      preHandler: authMiddleware(),
    },
    async (request, reply) => {
      const authUser = getAuthUser(request);
      const user = await getUserByFirebaseUid(authUser.uid, authUser.email, authUser.emailVerified);

      // Get user's households (may be empty)
      const households = await getUserHouseholds(user.id);

      return reply.send({
        success: true,
        data: {
          id: user.id,
          email: user.email,
          firebaseUid: user.firebaseUid,
          createdAt: user.createdAt,
          households,
        },
      });
    }
  );

  /**
   * POST /auth/sync
   * Sync Firebase user with database
   * Called after successful Firebase authentication
   * Optionally accepts referralCode in body to process referral
   */
  app.post(
    '/sync',
    {
      schema: {
        description: 'Sync Firebase user with database. Called after successful Firebase authentication. Optionally accepts referralCode in body.',
        tags: ['Auth'],
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          properties: {
            referralCode: { type: 'string', maxLength: 20 },
          },
          // Allow empty object when no referralCode is provided
          additionalProperties: false,
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: {
                type: 'object',
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  email: { type: 'string', format: 'email' },
                  emailVerified: { type: 'boolean' },
                  createdAt: { type: 'string', format: 'date-time' },
                  householdId: { type: 'string', format: 'uuid' },
                },
              },
            },
          },
          401: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              error: { type: 'string' },
            },
          },
        },
      },
      preHandler: authMiddleware({ requireEmailVerified: false }),
    },
    async (request, reply) => {
      const authUser = getAuthUser(request);
      const body = request.body as { referralCode?: string } | undefined;
      const referralCode = body?.referralCode;

      // Create or get user
      const user = await getUserByFirebaseUid(authUser.uid, authUser.email, authUser.emailVerified);

      // Process referral code if provided (only for users without existing referral record)
      // The processReferralCode function already handles duplicate checks and validation
      if (referralCode) {
        // Check if user already has a referral record
        const existingReferral = await prisma.referral.findUnique({
          where: {
            referredId: user.id,
          },
        });

        // Process referral if user doesn't have one yet
        // Also check if user was created recently (within 5 minutes) to avoid processing for very old users
        const hasNoReferralRecord = !existingReferral;
        const wasCreatedRecently = user.createdAt && 
          new Date().getTime() - new Date(user.createdAt).getTime() < 300000; // 5 minutes threshold
        
        if (hasNoReferralRecord && wasCreatedRecently) {
          try {
            console.log(`[Referral] Processing referral code ${referralCode} for user ${user.id}`);
            const referrerId = await processReferralCode(referralCode, user.id);
            if (referrerId) {
              console.log(`[Referral] Successfully processed referral: ${referrerId} -> ${user.id}`);
            } else {
              console.log(`[Referral] Referral code ${referralCode} is invalid or already processed`);
            }
          } catch (error) {
            // Log error but don't fail signup - referral is not critical
            console.error('[Referral] Error processing referral code:', error);
          }
        } else {
          if (existingReferral) {
            console.log(`[Referral] User ${user.id} already has a referral record (referrer: ${existingReferral.referrerId}), skipping`);
          } else if (!wasCreatedRecently) {
            console.log(`[Referral] User ${user.id} was created more than 5 minutes ago, skipping referral processing`);
          }
        }
      }

      // Create personal household automatically if it doesn't exist
      // This ensures users always have a household from the first login
      const household = await getOrCreatePersonalHousehold(user.id, user.email);

      return reply.send({
        success: true,
        data: {
          id: user.id,
          email: user.email,
          emailVerified: authUser.emailVerified,
          createdAt: user.createdAt,
          householdId: household.id, // Return household ID so frontend can save it
        },
      });
    }
  );
}







// ============================================================================
// AUTH CONFIG DISCOVERY (public) — ADR-0004
// ============================================================================

/**
 * GET /auth/config — public, unauthenticated. Lets a client (e.g. the iOS app pointed at a
 * self-hosted backend) discover how this backend authenticates before showing a login screen.
 * Returned unwrapped (like /health) so probes can read it without the {success,data} envelope.
 */
function registerAuthConfigRoute(app: FastifyInstance) {
  app.get(
    '/config',
    {
      schema: {
        description: 'Public auth configuration (auth mode + Firebase web config if any).',
        tags: ['Auth'],
        response: {
          200: {
            type: 'object',
            properties: {
              authMode: { type: 'string', enum: ['firebase', 'local'] },
              requiresEmailVerification: { type: 'boolean' },
              registrationAllowed: { type: 'boolean' },
              firebase: {
                type: 'object',
                nullable: true,
                additionalProperties: true,
                properties: {
                  apiKey: { type: 'string' },
                  projectId: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    async (_request, reply) => {
      const firebase =
        env.AUTH_MODE === 'firebase' && env.AUTH_FIREBASE_WEB_API_KEY
          ? { apiKey: env.AUTH_FIREBASE_WEB_API_KEY, projectId: env.FIREBASE_PROJECT_ID }
          : undefined;
      return reply.send({
        authMode: env.AUTH_MODE,
        requiresEmailVerification:
          env.AUTH_MODE === 'local' ? env.AUTH_REQUIRE_EMAIL_VERIFICATION : true,
        registrationAllowed: env.AUTH_MODE === 'local' && env.AUTH_ALLOW_REGISTRATION,
        ...(firebase ? { firebase } : {}),
      });
    }
  );
}

// ============================================================================
// LOCAL AUTH (email/password + JWT) — only active when AUTH_MODE=local (ADR-0004)
// ============================================================================

const emailPattern = '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$';

/** Ensures local auth is enabled; otherwise the endpoints reject cleanly. */
function assertLocalMode() {
  if (env.AUTH_MODE !== 'local') {
    throw new BadRequestError('Local authentication is not enabled on this backend.');
  }
}

/** Registration lock for self-hosted deploys: closed sign-ups reject before any DB work. */
export function assertRegistrationAllowed(
  allowRegistration: boolean = env.AUTH_ALLOW_REGISTRATION
) {
  if (!allowRegistration) {
    throw new ForbiddenError('Registration is closed on this server.');
  }
}

function issueToken(firebaseUid: string, email: string) {
  const ttlSeconds = Math.floor(env.AUTH_TOKEN_TTL_HOURS * 3600);
  const token = signJwt(
    // Local users own their server; treat email as verified (no mail flow exists).
    { sub: firebaseUid, email, email_verified: true },
    env.AUTH_JWT_SECRET as string,
    ttlSeconds
  );
  return { token, expiresIn: ttlSeconds };
}

/** Password guessing / sign-up spam guard for the local-mode credential endpoints (per IP). */
const CREDENTIAL_RATE_LIMIT = { max: 10, timeWindow: 15 * 60 * 1000 };

function registerLocalAuthRoutes(app: FastifyInstance) {
  app.post(
    '/register',
    {
      config: { rateLimit: CREDENTIAL_RATE_LIMIT },
      schema: {
        description: 'Local mode: create an account with email/password and receive a JWT.',
        tags: ['Auth'],
        body: {
          type: 'object',
          required: ['email', 'password'],
          additionalProperties: false,
          properties: {
            email: { type: 'string', pattern: emailPattern, maxLength: 254 },
            password: { type: 'string', minLength: 8, maxLength: 128 },
            displayName: { type: 'string', maxLength: 100 },
          },
        },
      },
    },
    async (request, reply) => {
      assertLocalMode();
      assertRegistrationAllowed();
      const { email, password, displayName } = request.body as {
        email: string;
        password: string;
        displayName?: string;
      };
      const normalizedEmail = email.trim().toLowerCase();

      const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (existing) {
        throw new ConflictError('An account with this email already exists.');
      }

      const user = await prisma.user.create({
        data: {
          firebaseUid: `local:${crypto.randomUUID()}`,
          email: normalizedEmail,
          passwordHash: hashPassword(password),
          displayName: displayName?.trim() || null,
        },
      });

      const household = await getOrCreatePersonalHousehold(user.id, user.email);
      const { token, expiresIn } = issueToken(user.firebaseUid, user.email);

      return reply.code(201).send({
        success: true,
        data: {
          token,
          expiresIn,
          user: {
            id: user.id,
            email: user.email,
            emailVerified: true,
            householdId: household.id,
          },
        },
      });
    }
  );

  app.post(
    '/login',
    {
      config: { rateLimit: CREDENTIAL_RATE_LIMIT },
      schema: {
        description: 'Local mode: sign in with email/password and receive a JWT.',
        tags: ['Auth'],
        body: {
          type: 'object',
          required: ['email', 'password'],
          additionalProperties: false,
          properties: {
            email: { type: 'string', maxLength: 254 },
            password: { type: 'string', maxLength: 128 },
          },
        },
      },
    },
    async (request, reply) => {
      assertLocalMode();
      const { email, password } = request.body as { email: string; password: string };
      const normalizedEmail = email.trim().toLowerCase();

      const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      // Generic message either way to avoid leaking which emails exist.
      if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
        throw new UnauthorizedError('Invalid email or password.');
      }

      const household = await getOrCreatePersonalHousehold(user.id, user.email);
      const { token, expiresIn } = issueToken(user.firebaseUid, user.email);

      return reply.send({
        success: true,
        data: {
          token,
          expiresIn,
          user: {
            id: user.id,
            email: user.email,
            emailVerified: true,
            householdId: household.id,
          },
        },
      });
    }
  );
}
