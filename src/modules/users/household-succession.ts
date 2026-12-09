interface SuccessionMember {
  id: string;
  role: string;
  createdAt: Date;
}

/**
 * Who becomes OWNER when `leaving` is removed from a household it owned alone, so a household
 * with members left never ends up without an owner: the longest-standing remaining member.
 * Null when nobody needs promoting (the leaver is not an owner, another owner remains, or no one
 * is left and the household is deleted instead).
 */
export function ownerSuccessor<T extends SuccessionMember>(leaving: T, members: T[]): T | null {
  if (leaving.role !== 'OWNER') return null;
  const others = members.filter((m) => m.id !== leaving.id);
  if (others.length === 0 || others.some((m) => m.role === 'OWNER')) return null;
  return [...others].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
}
