-- Sponsored onboardings, and the requests for them (for the per-IP limit).
-- CreateEnum
CREATE TYPE "SponsorshipStatus" AS ENUM ('PREPARED', 'SUBMITTED', 'CONFIRMED', 'FAILED');

-- CreateTable
CREATE TABLE "sponsorships" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "wallet_address" TEXT NOT NULL,
    "sponsor_account" TEXT NOT NULL,
    "ip" TEXT NOT NULL,
    "status" "SponsorshipStatus" NOT NULL DEFAULT 'PREPARED',
    "create_account" BOOLEAN NOT NULL,
    "asset_code" TEXT NOT NULL,
    "asset_issuer" TEXT NOT NULL,
    "sequence" TEXT NOT NULL,
    "fee_stroops" INTEGER NOT NULL,
    "reserve_xlm" DECIMAL(24,7) NOT NULL,
    "xdr" TEXT NOT NULL,
    "tx_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "submitted_at" TIMESTAMP(3),
    "confirmed_at" TIMESTAMP(3),
    "failure_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sponsorships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sponsorship_requests" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "ip" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sponsorship_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sponsorships_project_id_wallet_address_idx" ON "sponsorships"("project_id", "wallet_address");

-- CreateIndex
CREATE INDEX "sponsorships_project_id_created_at_idx" ON "sponsorships"("project_id", "created_at");

-- CreateIndex
CREATE INDEX "sponsorships_session_id_idx" ON "sponsorships"("session_id");

-- CreateIndex
CREATE INDEX "sponsorship_requests_project_id_ip_created_at_idx" ON "sponsorship_requests"("project_id", "ip", "created_at");

-- AddForeignKey
ALTER TABLE "sponsorships" ADD CONSTRAINT "sponsorships_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sponsorships" ADD CONSTRAINT "sponsorships_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "ramp_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sponsorship_requests" ADD CONSTRAINT "sponsorship_requests_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Closed to Supabase's REST API, like every other table (see 20261123020000).
ALTER TABLE "sponsorships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sponsorship_requests" ENABLE ROW LEVEL SECURITY;
