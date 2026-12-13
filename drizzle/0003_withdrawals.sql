CREATE TYPE "public"."withdrawal_status" AS ENUM('pending', 'signed', 'broadcast', 'confirmed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TABLE "withdrawals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"user_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"to_address" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"status" "withdrawal_status" DEFAULT 'pending' NOT NULL,
	"from_address" text,
	"nonce" integer,
	"tx_hash" text,
	"raw_transaction" text,
	"max_fee" numeric(78, 0),
	"fee" numeric(78, 0),
	"block_number" bigint,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"signed_at" timestamp with time zone,
	"last_broadcast_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "withdrawals_user_idempotency_uq" UNIQUE("user_id","idempotency_key"),
	CONSTRAINT "withdrawals_sender_nonce_uq" UNIQUE("chain_id","from_address","nonce"),
	CONSTRAINT "withdrawals_tx_hash_uq" UNIQUE("tx_hash"),
	CONSTRAINT "withdrawals_amount_positive" CHECK ("withdrawals"."amount" > 0),
	CONSTRAINT "withdrawals_signed_has_transaction" CHECK (("withdrawals"."status" IN ('pending', 'cancelled')) = ("withdrawals"."raw_transaction" IS NULL)),
	CONSTRAINT "withdrawals_transaction_complete" CHECK (("withdrawals"."raw_transaction" IS NULL) = ("withdrawals"."tx_hash" IS NULL AND "withdrawals"."nonce" IS NULL AND "withdrawals"."from_address" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "withdrawals_open_idx" ON "withdrawals" USING btree ("chain_id","status","created_at") WHERE "withdrawals"."status" IN ('pending', 'signed', 'broadcast');--> statement-breakpoint
CREATE INDEX "withdrawals_user_idx" ON "withdrawals" USING btree ("user_id","asset_id","created_at");