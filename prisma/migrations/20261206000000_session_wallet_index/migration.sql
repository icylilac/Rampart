-- Public receipt lookups by wallet (GET /v1/receipts?wallet=...).
CREATE INDEX "ramp_sessions_wallet_address_idx" ON "ramp_sessions"("wallet_address");
