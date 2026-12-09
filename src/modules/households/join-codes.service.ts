import { randomInt } from 'node:crypto';
import type { HouseholdRole } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import {
  AppError,
  HouseholdFullError,
  HouseholdMemberExistsError,
} from '../../shared/errors/index.js';

/** Without 0/O, 1/I/L: a code read aloud or copied by hand still matches. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
/** Long enough to share over a chat and install the app, short enough to not linger. */
const CODE_TTL_HOURS = 48;
/** Same family-plan limit as invites (households.service inviteMember). */
const MAX_MEMBERS = 2;

/** 404: unknown, used, revoked or expired code; one answer for all so a guess learns nothing. */
export class JoinCodeInvalidError extends AppError {
  constructor(message: string = 'Join code is invalid or expired') {
    super(message, 404, 'JOIN_CODE_INVALID');
  }
}

export function generateCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

/** Accepts "abcd-2345", " ABCD 2345 " or a pasted link ending in the code. */
export function normalizeCode(raw: string): string {
  const tail = raw.trim().split('/').pop() ?? '';
  return tail.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function activeWhere(now: Date) {
  return { usedAt: null, revokedAt: null, expiresAt: { gt: now } };
}

function view(joinCode: { id: string; code: string; role: HouseholdRole; expiresAt: Date; createdAt: Date }) {
  return {
    id: joinCode.id,
    code: joinCode.code,
    role: joinCode.role,
    expiresAt: joinCode.expiresAt,
    createdAt: joinCode.createdAt,
  };
}

/**
 * A new code for the household. Any code still active is revoked, so there is only ever one
 * link in circulation and sharing a new one invalidates the old.
 */
export async function createJoinCode(householdId: string, createdById: string, role: HouseholdRole) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CODE_TTL_HOURS * 60 * 60 * 1000);

  const members = await prisma.householdMember.count({ where: { householdId } });
  if (members >= MAX_MEMBERS) {
    throw new HouseholdFullError();
  }

  return await prisma.$transaction(async (tx) => {
    await tx.householdJoinCode.updateMany({
      where: { householdId, ...activeWhere(now) },
      data: { revokedAt: now },
    });
    // ~40 bits of entropy: a collision is practically impossible, but retry rather than 500
    for (let attempt = 0; ; attempt += 1) {
      try {
        const created = await tx.householdJoinCode.create({
          data: { householdId, createdById, role, expiresAt, code: generateCode() },
        });
        return view(created);
      } catch (error) {
        const duplicate = (error as { code?: string }).code === 'P2002';
        if (!duplicate || attempt >= 2) throw error;
      }
    }
  });
}

/** The household's code still waiting to be used, if any. */
export async function getActiveJoinCode(householdId: string) {
  const joinCode = await prisma.householdJoinCode.findFirst({
    where: { householdId, ...activeWhere(new Date()) },
    orderBy: { createdAt: 'desc' },
  });
  return joinCode ? view(joinCode) : null;
}

export async function revokeJoinCode(householdId: string, joinCodeId: string) {
  await prisma.householdJoinCode.updateMany({
    where: { id: joinCodeId, householdId, usedAt: null, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

async function findActive(rawCode: string) {
  const code = normalizeCode(rawCode);
  if (code.length !== CODE_LENGTH) throw new JoinCodeInvalidError();
  const joinCode = await prisma.householdJoinCode.findFirst({
    where: { code, ...activeWhere(new Date()) },
    include: {
      household: { select: { id: true, name: true } },
      createdBy: { select: { displayName: true, email: true } },
    },
  });
  if (!joinCode) throw new JoinCodeInvalidError();
  return joinCode;
}

/** What the confirm screen shows before joining. */
export async function previewJoinCode(rawCode: string, userId: string) {
  const joinCode = await findActive(rawCode);
  const alreadyMember = await prisma.householdMember.findUnique({
    where: { householdId_userId: { householdId: joinCode.householdId, userId } },
    select: { id: true },
  });
  return {
    householdId: joinCode.household.id,
    householdName: joinCode.household.name,
    inviterName: joinCode.createdBy.displayName || joinCode.createdBy.email,
    role: joinCode.role,
    expiresAt: joinCode.expiresAt,
    alreadyMember: Boolean(alreadyMember),
  };
}

/** Joins the household at once. The code is consumed in the same transaction as the membership. */
export async function redeemJoinCode(rawCode: string, userId: string) {
  const joinCode = await findActive(rawCode);
  const now = new Date();

  return await prisma.$transaction(async (tx) => {
    const existing = await tx.householdMember.findUnique({
      where: { householdId_userId: { householdId: joinCode.householdId, userId } },
      select: { id: true },
    });
    if (existing) throw new HouseholdMemberExistsError();

    const members = await tx.householdMember.count({ where: { householdId: joinCode.householdId } });
    if (members >= MAX_MEMBERS) throw new HouseholdFullError();

    // Conditional claim: two people redeeming the same code at once, only one gets in
    const { count } = await tx.householdJoinCode.updateMany({
      where: { id: joinCode.id, ...activeWhere(now) },
      data: { usedAt: now, usedById: userId },
    });
    if (count === 0) throw new JoinCodeInvalidError();

    await tx.householdMember.create({
      data: { householdId: joinCode.householdId, userId, role: joinCode.role },
    });

    return {
      householdId: joinCode.household.id,
      householdName: joinCode.household.name,
      role: joinCode.role,
    };
  });
}
