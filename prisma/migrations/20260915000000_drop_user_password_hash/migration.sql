-- AlterTable: drop password_hash — local auth mode (self-host) was removed; the backend
-- authenticates exclusively via Firebase. The column was only ever set for local users.
ALTER TABLE "users" DROP COLUMN "password_hash";
