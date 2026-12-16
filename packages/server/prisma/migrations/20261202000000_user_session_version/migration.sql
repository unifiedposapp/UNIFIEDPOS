ALTER TABLE "users" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;

-- Keep existing sessions revoked if an already disabled account is reactivated.
UPDATE "users" SET "sessionVersion" = 1 WHERE NOT "isActive";
