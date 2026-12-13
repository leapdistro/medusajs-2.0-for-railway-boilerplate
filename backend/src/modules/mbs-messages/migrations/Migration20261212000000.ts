import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/* Written by hand (not db:generate). Additive only: two new tables. */
export class Migration20261212000000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "mbs_message_thread" ("id" text not null, "source" text not null default 'contact', "email" text not null, "name" text not null, "company" text null, "phone" text null, "subject" text not null, "status" text not null default 'open', "unread" boolean not null default true, "reply_token" text not null, "last_message_at" text not null, "last_direction" text not null default 'in', "preview" text not null default '', "message_count" integer not null default 0, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "mbs_message_thread_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_mbs_message_thread_deleted_at" ON "mbs_message_thread" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_mbs_message_thread_reply_token_unique" ON "mbs_message_thread" ("reply_token") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_mbs_message_thread_status_last_message_at" ON "mbs_message_thread" ("status", "last_message_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_mbs_message_thread_email" ON "mbs_message_thread" ("email") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "mbs_message" ("id" text not null, "thread_id" text not null, "direction" text not null, "body" text not null, "body_full" text null, "from_email" text null, "from_name" text null, "sent_by" text null, "status" text not null default 'received', "error" text null, "provider_id" text null, "attachments" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "mbs_message_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_mbs_message_deleted_at" ON "mbs_message" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_mbs_message_thread_id_created_at" ON "mbs_message" ("thread_id", "created_at") WHERE deleted_at IS NULL;`);
    /* Not filtered on deleted_at: a received email is never stored twice. */
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_mbs_message_provider_id_unique" ON "mbs_message" ("provider_id") WHERE provider_id IS NOT NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "mbs_message" cascade;`);
    this.addSql(`drop table if exists "mbs_message_thread" cascade;`);
  }

}
