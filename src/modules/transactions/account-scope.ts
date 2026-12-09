/**
 * Which accounts a household's transactions may still move money on.
 *
 * A transaction lives in one household, but in a shared household it can point at a member's
 * personal account (see createTransaction). Editing or deleting that transaction later must not
 * touch the personal account once its owner left the household or stopped sharing it, otherwise
 * any EDITOR could rewrite someone else's personal balance.
 */

export interface ScopeMember {
  userId: string;
  /** The member's personal household: the oldest household they belong to. */
  personalHouseholdId: string | null;
  sharedAccountIds: unknown;
  allowPersonalAccountAccess: boolean;
}

export interface ScopedAccount {
  id: string;
  householdId: string;
}

function sharesAccount(member: ScopeMember, accountId: string): boolean {
  const ids = member.sharedAccountIds;
  return Array.isArray(ids) && ids.includes(accountId);
}

/**
 * True when a transaction in `householdId` may change the balance of `account`: the account
 * belongs to the household, or it is the personal account of a current member who is the acting
 * user or still shares it (explicitly, or through the legacy allow-all flag).
 */
export function isAccountInScope(
  account: ScopedAccount,
  householdId: string,
  members: ScopeMember[],
  actingUserId?: string
): boolean {
  if (account.householdId === householdId) return true;
  const owner = members.find((m) => m.personalHouseholdId === account.householdId);
  if (!owner) return false;
  if (actingUserId && owner.userId === actingUserId) return true;
  return sharesAccount(owner, account.id) || owner.allowPersonalAccountAccess;
}
