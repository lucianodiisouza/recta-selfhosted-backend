-- AlterTable: re-add password_hash. Local auth mode (self-host without Firebase, ADR-0004)
-- was briefly removed and dropped in one deploy; this restores the column. Nullable — unused
-- in Firebase mode, set only for local-mode users.
ALTER TABLE "users" ADD COLUMN "password_hash" TEXT;
