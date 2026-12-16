-- The operator dashboard reads one project's sessions, in one mode, by time.
CREATE INDEX "ramp_sessions_project_id_livemode_created_at_idx" ON "ramp_sessions"("project_id", "livemode", "created_at");
-- A session's webhooks, for its timeline, and a project's recent ones.
CREATE INDEX "webhook_deliveries_session_id_idx" ON "webhook_deliveries"("session_id");
CREATE INDEX "webhook_deliveries_project_id_created_at_idx" ON "webhook_deliveries"("project_id", "created_at");
