import type { FastifyRequest } from 'fastify';
import type { HouseholdRole, Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../db/prisma.js';
import { ForbiddenError, NotFoundError, InsufficientRoleError, EmailNotVerifiedError } from '../errors/index.js';
import { getAuthUser } from './auth.middleware.js';
import * as householdsService from '../../modules/households/households.service.js';
import { forgetUserRef, getCachedUserRef, rememberUserRef, type CachedUserRef } from '../services/user-ref-cache.js';

/**
 * Household membership context
 */
export interface HouseholdMembership {
  memberId: string;
  householdId: string;
  userId: string;
  role: HouseholdRole;
}

/**
 * Role hierarchy for permission checks
 * Higher number = more permissions
 */
const ROLE_HIERARCHY: Record<HouseholdRole, number> = {
  VIEWER: 1,
  EDITOR: 2,
  OWNER: 3,
};

/**
 * Check if a role has at least the required level
 */
function hasRoleLevel(userRole: HouseholdRole, requiredRole: HouseholdRole): boolean {
  return ROLE_HIERARCHY[userRole] >= ROLE_HIERARCHY[requiredRole];
}

/** Every scalar user field except the credential hash — safe to return from the API. */
export const safeUserSelect = {
  id: true,
  firebaseUid: true,
  email: true,
  createdAt: true,
  updatedAt: true,
  displayName: true,
  isPremium: true,
  onboardingCompleted: true,
  onboardingRestartedAt: true,
  theme: true,
  baseCurrency: true,
  locale: true,
  country: true,
  referralCode: true,
  dashboardPreferences: true,
  lastRecurringProcessedMonth: true,
  lastRecurringProcessedAt: true,
  preferencesUpdatedAt: true,
  lastClientPlatform: true,
  lastAppVersion: true,
  lastAppBuild: true,
  lastSeenAt: true,
} satisfies Prisma.UserSelect;

/**
 * Get user's database record from Firebase UID
 * Creates user if doesn't exist (for first login)
 * Handles case where user exists with same email but different firebaseUid: the existing row is
 * only adopted when the token proves the email (email_verified), otherwise anyone able to get a
 * token for an unverified address could take over that user's data.
 */
export async function getUserByFirebaseUid(firebaseUid: string, email: string, emailVerified: boolean) {
  // Validate email - must be a non-empty string
  if (!email || email.trim() === '') {
    throw new Error('Email is required to create user');
  }

  const trimmedEmail = email.trim();

  // First, try to find user by firebaseUid
  let user = await prisma.user.findUnique({
    where: { firebaseUid },
    select: safeUserSelect,
  });

  if (user) {
    rememberUserRef(firebaseUid, user);
    return user;
  }

  // If not found by firebaseUid, check if user exists with same email
  // This can happen if Firebase UID changed or there's data inconsistency
  const existingUserByEmail = await prisma.user.findUnique({
    where: { email: trimmedEmail },
    select: safeUserSelect,
  });

  if (existingUserByEmail) {
    if (!emailVerified) {
      // Verifying the email (then signing in again) relinks the account
      throw new EmailNotVerifiedError();
    }
    // Update the existing user's firebaseUid to match current Firebase auth
    // This handles cases where Firebase UID changed or was updated
    user = await prisma.user.update({
      where: { id: existingUserByEmail.id },
      data: { firebaseUid },
      select: safeUserSelect,
    });
    // The previous uid no longer maps to this row.
    forgetUserRef(user.id);
    rememberUserRef(firebaseUid, user);
    return user;
  }

  // User doesn't exist, create new one. A fresh sign-in fires several requests at
  // once; when a parallel one wins the insert, read the row it created.
  try {
    user = await prisma.user.create({
      data: {
        firebaseUid,
        email: trimmedEmail,
      },
      select: safeUserSelect,
    });
  } catch (error) {
    const raced =
      typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002';
    if (!raced) throw error;
    const winner = await prisma.user.findUnique({ where: { firebaseUid }, select: safeUserSelect });
    if (!winner) throw error;
    user = winner;
  }

  rememberUserRef(firebaseUid, user);
  return user;
}

/**
 * The caller's user id/email, from the short-lived uid cache when possible (see
 * user-ref-cache.ts), otherwise via getUserByFirebaseUid (which also creates/relinks the row).
 */
export async function getCurrentUserRef(request: FastifyRequest): Promise<CachedUserRef> {
  const authUser = getAuthUser(request);
  const cached = getCachedUserRef(authUser.uid);
  if (cached) return cached;
  const user = await getUserByFirebaseUid(authUser.uid, authUser.email, authUser.emailVerified);
  return { id: user.id, email: user.email };
}

/**
 * Get household membership for the current user
 * Returns null if user is not a member
 */
export async function getHouseholdMembership(
  userId: string,
  householdId: string
): Promise<HouseholdMembership | null> {
  const member = await prisma.householdMember.findUnique({
    where: {
      householdId_userId: {
        householdId,
        userId,
      },
    },
  });

  if (!member) {
    return null;
  }

  return {
    memberId: member.id,
    householdId: member.householdId,
    userId: member.userId,
    role: member.role,
  };
}

/**
 * Require user to be a member of the specified household
 * Throws ForbiddenError if not a member
 */
export async function requireHouseholdMember(
  request: FastifyRequest,
  householdId: string
): Promise<HouseholdMembership> {
  const user = await getCurrentUserRef(request);

  // Membership is always read fresh (never cached), so role changes apply immediately.
  const membership = await getHouseholdMembership(user.id, householdId);
  if (membership) {
    return membership;
  }

  // Not a member: same answers as before, only computed on this (rare) path.
  const household = await prisma.household.findUnique({
    where: { id: householdId },
    select: { id: true },
  });
  if (!household) {
    throw new NotFoundError('Household');
  }
  throw new ForbiddenError();
}

/**
 * Require user to have at least the specified role in the household
 * Checks role hierarchy: OWNER > EDITOR > VIEWER
 */
export async function requireRole(
  request: FastifyRequest,
  householdId: string,
  requiredRole: HouseholdRole
): Promise<HouseholdMembership> {
  const membership = await requireHouseholdMember(request, householdId);

  if (!hasRoleLevel(membership.role, requiredRole)) {
    throw new InsufficientRoleError();
  }

  return membership;
}

/**
 * Require user to be the OWNER of the household
 */
export async function requireOwner(
  request: FastifyRequest,
  householdId: string
): Promise<HouseholdMembership> {
  return requireRole(request, householdId, 'OWNER');
}

/**
 * Require user to be at least an EDITOR
 */
export async function requireEditor(
  request: FastifyRequest,
  householdId: string
): Promise<HouseholdMembership> {
  return requireRole(request, householdId, 'EDITOR');
}

/**
 * Get user's accessible households
 */
export async function getUserHouseholds(userId: string) {
  const memberships = await prisma.householdMember.findMany({
    where: { userId },
    include: {
      household: true,
    },
    orderBy: {
      createdAt: 'asc',
    },
  });

  return memberships
    .map((m: Prisma.HouseholdMemberGetPayload<{ include: { household: true } }>) => {
      const household = m.household;
      if (!household || !household.id) {
        console.warn('[getUserHouseholds] Invalid household in membership:', { memberId: m.id, household });
        return null;
      }
      return {
        id: household.id,
        name: household.name,
        createdAt: household.createdAt,
        updatedAt: household.updatedAt,
        role: m.role,
        joinedAt: m.createdAt,
      };
    })
    .filter((h): h is NonNullable<typeof h> => h !== null);
}

/**
 * Ensure user has a personal household, creating one if needed
 * Returns the household ID
 */
export async function ensurePersonalHousehold(request: FastifyRequest): Promise<string> {
  const user = await getCurrentUserRef(request);

  const household = await householdsService.getOrCreatePersonalHousehold(user.id, user.email);
  return household.id;
}






