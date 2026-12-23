import { Migration } from "@mikro-orm/migrations"

// Sellers need an administrator's approval. Whoever already sells (a listing, a
// build listing or a payout account) keeps selling: they start as approved.
export class Migration20261223120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table if not exists "interfacer_seller_approval" ("id" text not null, "person_id" text not null, "revision" integer not null, "entry_key" text not null, "status" text check ("status" in ('pending', 'approved', 'rejected')) not null, "note" text null, "person_name" text null, "actor_person_id" text null, "authorization" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "interfacer_seller_approval_pkey" primary key ("id"));`)
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_interfacer_seller_approval_entry_key_unique" ON "interfacer_seller_approval" (entry_key) WHERE deleted_at IS NULL;`)
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_interfacer_seller_approval_person_id" ON "interfacer_seller_approval" (person_id, revision) WHERE deleted_at IS NULL;`)
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_interfacer_seller_approval_deleted_at" ON "interfacer_seller_approval" (deleted_at) WHERE deleted_at IS NULL;`)
    this.addSql(`insert into "interfacer_seller_approval" ("id", "person_id", "revision", "entry_key", "status") select 'ifsap_' || md5(person_id), person_id, 1, person_id || ':1', 'approved' from (select seller_agent_id as person_id from "interfacer_listing_binding" where deleted_at is null union select owner_agent_id from "interfacer_build_listing" where deleted_at is null union select person_id from "interfacer_seller_account" where deleted_at is null) sellers on conflict do nothing;`)
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "interfacer_seller_approval" cascade;`)
  }
}
