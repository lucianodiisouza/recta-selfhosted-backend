import { isIP } from 'node:net';

/**
 * Parses TRUST_PROXY into Fastify's `trustProxy` option.
 *
 * Default (unset/false/0/no/off): trust nobody — request.ip is the socket
 * address and a client-supplied X-Forwarded-For is ignored. Behind a reverse
 * proxy, set either the number of proxy hops ("1" for one proxy) or a
 * comma-separated allowlist of proxy IPs/CIDRs; XFF is then honored only from
 * those hops. Bare "true" would trust an arbitrary XFF from anyone (rate-limit
 * and audit-log spoofing), so it is rejected instead of honored.
 */
export type TrustProxyValue = false | number | string[];

const MAX_HOPS = 10;

function isValidCidr(entry: string): boolean {
  const [addr, prefix, ...rest] = entry.split('/');
  if (rest.length > 0 || !addr || prefix === undefined) return false;
  const version = isIP(addr);
  if (version === 0) return false;
  if (!/^\d+$/.test(prefix)) return false;
  const bits = Number(prefix);
  return bits >= 0 && bits <= (version === 4 ? 32 : 128);
}

export function parseTrustProxy(value: string | undefined): TrustProxyValue {
  const raw = (value ?? '').trim();
  const lower = raw.toLowerCase();
  if (['', 'false', '0', 'no', 'off'].includes(lower)) return false;
  if (['true', 'yes', 'on'].includes(lower)) {
    throw new Error(
      'TRUST_PROXY=true trusts any X-Forwarded-For; set a hop count (e.g. 1) or proxy IPs/CIDRs instead'
    );
  }
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    if (hops >= 1 && hops <= MAX_HOPS) return hops;
    throw new Error(`TRUST_PROXY hop count must be between 1 and ${MAX_HOPS}`);
  }
  const entries = raw.split(',').map((e) => e.trim()).filter(Boolean);
  if (entries.length > 0 && entries.every((e) => isIP(e) !== 0 || isValidCidr(e))) {
    return entries;
  }
  throw new Error('TRUST_PROXY must be false, a hop count, or a comma-separated list of proxy IPs/CIDRs');
}
