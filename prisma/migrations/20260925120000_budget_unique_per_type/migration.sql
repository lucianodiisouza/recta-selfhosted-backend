-- One budget per household, category, month AND type: the GENERAL pseudo-category is shared by the
-- income and the expense budget of the same month, so the old key (without type) rejected the second.
-- The new key is looser than the old one, so existing rows cannot violate it.

-- CreateIndex
CREATE UNIQUE INDEX "budgets_household_id_category_name_month_type_key" ON "budgets"("household_id", "category_name", "month", "type");

-- DropIndex
DROP INDEX "budgets_household_id_category_name_month_key";
