/**
 * A user's own referral code is derived by the server from their Firebase uid and cannot be
 * edited by the client, so nobody can take over someone else's code.
 */
export function referralCodeFor(firebaseUid: string): string {
  return firebaseUid.replace(/-/g, '').slice(0, 8).toUpperCase();
}

/**
 * The referrer a code points at. Codes used to be client-editable, so a copied code can still be
 * stored on more than one user: the one whose uid derives the code is the rightful owner, and a
 * code shared by several users with no rightful owner resolves to nobody.
 */
export function pickReferrer<T extends { firebaseUid: string }>(candidates: T[], code: string): T | null {
  if (candidates.length === 1) return candidates[0];
  const owners = candidates.filter((c) => referralCodeFor(c.firebaseUid) === code);
  return owners.length === 1 ? owners[0] : null;
}
