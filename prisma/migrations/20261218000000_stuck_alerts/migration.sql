-- Stuck-session alerts: the reconciler flags a ramp that stays in a non-final
-- state too long, tells the project once per stuck spell, and logs each alert.

-- The stuck reason the project was last alerted about, and when; cleared when
-- the ramp moves on, so a later spell alerts again.
ALTER TABLE "ramp_sessions" ADD COLUMN "stuck_kind" TEXT;
ALTER TABLE "ramp_sessions" ADD COLUMN "stuck_alerted_at" TIMESTAMP(3);
CREATE INDEX "ramp_sessions_stuck_kind_idx" ON "ramp_sessions"("stuck_kind");

-- Where stuck alerts are emailed; null sends them to the project owner's email.
ALTER TABLE "projects" ADD COLUMN "alert_email" TEXT;

-- One row per alert sent, with what happened to its webhook and its email.
CREATE TABLE "stuck_alerts" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "livemode" BOOLEAN NOT NULL,
    "kind" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "status" "SessionStatus" NOT NULL,
    "stuck_since" TIMESTAMP(3) NOT NULL,
    "webhook_delivery_id" TEXT,
    "email_status" TEXT NOT NULL,
    "email_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stuck_alerts_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "stuck_alerts_project_id_livemode_created_at_idx" ON "stuck_alerts"("project_id", "livemode", "created_at");
CREATE INDEX "stuck_alerts_session_id_idx" ON "stuck_alerts"("session_id");
ALTER TABLE "stuck_alerts" ADD CONSTRAINT "stuck_alerts_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stuck_alerts" ADD CONSTRAINT "stuck_alerts_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "ramp_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
