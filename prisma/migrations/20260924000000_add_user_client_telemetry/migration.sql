-- AlterTable: last-seen client telemetry, fed by the X-Client-Platform / X-App-Version /
-- X-App-Build request headers. All nullable with no default: additive, metadata-only on
-- Postgres (no table rewrite), and existing rows simply read as "never seen".
ALTER TABLE "users" ADD COLUMN "last_client_platform" VARCHAR(16),
ADD COLUMN "last_app_version" VARCHAR(32),
ADD COLUMN "last_app_build" VARCHAR(16),
ADD COLUMN "last_seen_at" TIMESTAMPTZ(3);
