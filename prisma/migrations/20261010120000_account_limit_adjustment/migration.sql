-- AlterTable: manual adjustment of the card's used limit (fdbk #108). NOT NULL with a constant
-- default, so existing rows get 0 without a table rewrite and the available limit is unchanged.
ALTER TABLE "accounts" ADD COLUMN "limit_adjustment" DECIMAL(15,2) NOT NULL DEFAULT 0;
