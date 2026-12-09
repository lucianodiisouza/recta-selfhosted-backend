/**
 * API contract versioning (ADR-0003, iOS repo).
 *
 * Advertised by `GET /health` so clients — notably the iOS app pointed at a self-hosted
 * backend — can check compatibility before use.
 *
 * - `API_VERSION`: the data/endpoint contract version this backend implements. Bump the
 *   MINOR for additive, backward-compatible changes and the MAJOR for breaking ones. A
 *   self-hosted backend that falls behind the official `API_VERSION` signals the operator
 *   to update (keeping the schema in sync — the core self-host contract).
 * - `MIN_CLIENT_VERSION`: the minimum client app version this backend supports. Clients
 *   older than this should prompt the user to update.
 *
 * These are intentionally decoupled from the deploy version in package.json.
 */
export const API_VERSION = '1.0.0';
export const MIN_CLIENT_VERSION = '1.0.0';
