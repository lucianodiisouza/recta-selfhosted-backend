-- AlterTable: leave an account out of the total balance (fdbk #207). NOT NULL with a constant
-- default, so existing rows get false without a table rewrite and every total stays the same.
ALTER TABLE "accounts" ADD COLUMN "exclude_from_total" BOOLEAN NOT NULL DEFAULT false;
