-- Index tuning (2026-09-25). Plain CREATE INDEX (Prisma runs a migration as one transaction, so
-- CONCURRENTLY is not available); on the ~52k-row transactions table each build takes well under
-- a second. New indexes are created before the ones they replace are dropped.

-- Transactions list order (date, created_at, id DESC): the first page becomes an index range scan
-- instead of sorting every row of the household. Its household_id / (household_id, date) prefix
-- replaces transactions_household_id_idx and transactions_household_id_date_idx.
CREATE INDEX IF NOT EXISTS "transactions_household_id_date_created_at_id_idx"
  ON "transactions"("household_id", "date" DESC, "created_at" DESC, "id" DESC);

-- Card history / invoice periods (account + date range). Replaces transactions_account_id_idx.
CREATE INDEX IF NOT EXISTS "transactions_account_id_date_idx" ON "transactions"("account_id", "date");

-- Invoice payments are found by their `invoice_pay:<cardId>:` marker prefix. Only those rows (and
-- rare real attachments) have attachment_url, so this partial index stays tiny, and
-- text_pattern_ops lets the LIKE 'prefix%' match use it. Not expressible in schema.prisma.
CREATE INDEX IF NOT EXISTS "transactions_invoice_payment_idx"
  ON "transactions"("household_id", "attachment_url" text_pattern_ops)
  WHERE "attachment_url" IS NOT NULL;

-- Notification list (per user, newest first). Replaces notifications_user_id_idx.
CREATE INDEX IF NOT EXISTS "notifications_user_id_created_at_idx" ON "notifications"("user_id", "created_at" DESC);

-- Covered by the composites above.
DROP INDEX IF EXISTS "transactions_household_id_idx";
DROP INDEX IF EXISTS "transactions_household_id_date_idx";
DROP INDEX IF EXISTS "transactions_account_id_idx";
DROP INDEX IF EXISTS "notifications_user_id_idx";

-- Never used in production (0 scans): every notification query filters by user first.
DROP INDEX IF EXISTS "notifications_status_idx";
DROP INDEX IF EXISTS "notifications_type_idx";
