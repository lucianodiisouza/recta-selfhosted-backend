-- AlterTable: add password_hash to users for local auth mode (self-host without
-- Firebase, ADR-0004). Nullable — unused in Firebase mode.
ALTER TABLE "users" ADD COLUMN "password_hash" TEXT;
