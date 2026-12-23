CREATE TABLE "heartbeat_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"check_name" text NOT NULL,
	"status" text NOT NULL,
	"step" text,
	"detail" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"duration_ms" integer NOT NULL,
	"order_number" text,
	"payment_id" text,
	"refund" text,
	"unsettled" jsonb
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"state" text NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"source" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"channels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"last_error" text
);
--> statement-breakpoint
CREATE INDEX "heartbeat_runs_check_started_idx" ON "heartbeat_runs" USING btree ("check_name","started_at");--> statement-breakpoint
CREATE INDEX "notifications_key_created_idx" ON "notifications" USING btree ("key","created_at");--> statement-breakpoint
CREATE INDEX "notifications_status_due_idx" ON "notifications" USING btree ("status","next_attempt_at");