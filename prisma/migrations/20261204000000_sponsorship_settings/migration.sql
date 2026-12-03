-- Sponsored onboarding: the project's sponsor account and its limits.
ALTER TABLE "projects" ADD COLUMN "sponsor_account" TEXT;
ALTER TABLE "projects" ADD COLUMN "sponsor_wallet_limit" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "projects" ADD COLUMN "sponsor_ip_hourly_limit" INTEGER NOT NULL DEFAULT 5;
ALTER TABLE "projects" ADD COLUMN "sponsor_daily_limit" INTEGER NOT NULL DEFAULT 20;
ALTER TABLE "projects" ADD COLUMN "sponsor_max_fee_stroops" INTEGER NOT NULL DEFAULT 10000;
