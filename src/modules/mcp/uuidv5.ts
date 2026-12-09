import { createHash } from 'node:crypto';

/**
 * Namespace of the deterministic clientIds derived from statement line ids. Must stay equal to the
 * one in recta-mcp/src/server.js: re-importing a statement through the remote MCP has to produce
 * the same clientIds as imports made with the local MCP, or idempotency breaks.
 */
export const EXTERNAL_ID_NAMESPACE = '6f1d1c3e-6f9b-5b4a-9a62-7265637461ff';

/** UUID v5 (RFC 4122, SHA-1) of `name` in EXTERNAL_ID_NAMESPACE. */
export function uuidv5(name: string): string {
  const ns = Buffer.from(EXTERNAL_ID_NAMESPACE.replace(/-/g, ''), 'hex');
  const h = createHash('sha1').update(Buffer.concat([ns, Buffer.from(String(name), 'utf8')])).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}
