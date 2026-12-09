-- AlterTable: invoice payment that flipped a purchase from unpaid to paid. Undoing the payment
-- restores only the purchases tagged with its id. Nullable, no backfill: existing rows keep NULL.
ALTER TABLE "transactions" ADD COLUMN "settled_by_payment_id" UUID;
