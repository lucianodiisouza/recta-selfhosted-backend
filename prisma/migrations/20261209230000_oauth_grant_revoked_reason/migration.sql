-- Why an MCP connection ended (EPIC-MCP audit).
ALTER TABLE "oauth_grants" ADD COLUMN "revoked_reason" TEXT;
