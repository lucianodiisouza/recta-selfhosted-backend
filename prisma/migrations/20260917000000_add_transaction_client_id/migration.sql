-- AlterTable: optional client-generated idempotency key. Retried creates (offline outbox,
-- lost responses) carry the same client_id and get the existing transaction back.
ALTER TABLE "transactions" ADD COLUMN "client_id" UUID;

-- CreateIndex: unique per household; NULLs never conflict, so rows without a key are unaffected.
CREATE UNIQUE INDEX "transactions_household_id_client_id_key" ON "transactions"("household_id", "client_id");
