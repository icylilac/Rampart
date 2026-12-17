-- The webhook log reads one project's deliveries, in one mode, by time.
ALTER TABLE "webhook_deliveries" ADD COLUMN "livemode" BOOLEAN NOT NULL DEFAULT true;
UPDATE "webhook_deliveries" SET "livemode" = false WHERE "payload"->>'livemode' = 'false';
CREATE INDEX "webhook_deliveries_project_id_livemode_created_at_idx" ON "webhook_deliveries"("project_id", "livemode", "created_at");
-- A test event belongs to no session.
ALTER TABLE "webhook_deliveries" ALTER COLUMN "session_id" DROP NOT NULL;
-- When someone last resent it from the dashboard.
ALTER TABLE "webhook_deliveries" ADD COLUMN "resent_at" TIMESTAMP(3);
