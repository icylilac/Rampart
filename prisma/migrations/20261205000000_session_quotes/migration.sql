-- The quote a project selects for a session, bound to it.
-- CreateEnum
CREATE TYPE "QuoteType" AS ENUM ('INDICATIVE', 'FIRM');

-- CreateEnum
CREATE TYPE "SessionQuoteStatus" AS ENUM ('SELECTED', 'USED');

-- CreateTable
CREATE TABLE "session_quotes" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "livemode" BOOLEAN NOT NULL,
    "quote_id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "anchor_domain" TEXT,
    "direction" "Direction" NOT NULL,
    "type" "QuoteType" NOT NULL,
    "status" "SessionQuoteStatus" NOT NULL DEFAULT 'SELECTED',
    "sell_asset" TEXT NOT NULL,
    "buy_asset" TEXT NOT NULL,
    "sell_amount" DECIMAL(24,7) NOT NULL,
    "buy_amount" DECIMAL(24,7) NOT NULL,
    "price" TEXT,
    "total_price" TEXT,
    "fee" JSONB,
    "expires_at" TIMESTAMP(3),
    "provider_quote_id" TEXT,
    "selected" JSONB NOT NULL,
    "raw" JSONB,
    "digest" TEXT NOT NULL,
    "sep24_quote_id" TEXT,
    "sep24_note" TEXT,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "session_quotes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "session_quotes_session_id_key" ON "session_quotes"("session_id");

-- CreateIndex
CREATE UNIQUE INDEX "session_quotes_project_id_quote_id_key" ON "session_quotes"("project_id", "quote_id");

-- AddForeignKey
ALTER TABLE "session_quotes" ADD CONSTRAINT "session_quotes_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_quotes" ADD CONSTRAINT "session_quotes_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "ramp_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- Closed to Supabase's REST API, like every other table (see 20261123020000).
ALTER TABLE "session_quotes" ENABLE ROW LEVEL SECURITY;
