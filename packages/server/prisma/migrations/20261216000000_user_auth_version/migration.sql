-- AlterTable
ALTER TABLE "users" ADD COLUMN     "authVersion" INTEGER NOT NULL DEFAULT 0;

-- Revoke legacy tokens for accounts that are already inactive at rollout.
UPDATE "users" SET "authVersion" = 1 WHERE "isActive" = false;
