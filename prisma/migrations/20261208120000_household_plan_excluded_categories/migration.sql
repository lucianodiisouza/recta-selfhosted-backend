-- AlterTable: categories the household keeps out of the month plan and its spending alerts
-- (e.g. a commission paid on behalf of a company). Constant default: no table rewrite.
ALTER TABLE "households" ADD COLUMN "plan_excluded_categories" JSONB NOT NULL DEFAULT '[]';
