import { Migration } from "@mikro-orm/migrations"

// gui #1008: sellers' signed VAT profiles (append-only) and VIES consultations.
export class Migration20261221120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table if not exists "interfacer_seller_tax_profile" ("id" text not null, "person_id" text not null, "vat_registered" boolean not null, "vat_number" text null, "vat_rate_bps" integer null, "seller_check_id" text null, "authorization" jsonb not null, "signed_at" timestamptz not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "interfacer_seller_tax_profile_pkey" primary key ("id"), constraint "interfacer_seller_tax_profile_registration" check (("vat_registered" and "vat_number" is not null and "vat_rate_bps" between 1 and 2700) or (not "vat_registered" and "vat_number" is null and "vat_rate_bps" is null)));`)
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_interfacer_seller_tax_profile_person_id" ON "interfacer_seller_tax_profile" (person_id, signed_at) WHERE deleted_at IS NULL;`)
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_interfacer_seller_tax_profile_deleted_at" ON "interfacer_seller_tax_profile" (deleted_at) WHERE deleted_at IS NULL;`)

    this.addSql(`create table if not exists "interfacer_vat_check" ("id" text not null, "vat_number" text not null, "requester_vat" text null, "valid" boolean null, "status" text not null, "request_identifier" text null, "checked_at" timestamptz not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "interfacer_vat_check_pkey" primary key ("id"));`)
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_interfacer_vat_check_lookup" ON "interfacer_vat_check" (vat_number, requester_vat, checked_at) WHERE deleted_at IS NULL;`)
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_interfacer_vat_check_deleted_at" ON "interfacer_vat_check" (deleted_at) WHERE deleted_at IS NULL;`)
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "interfacer_vat_check" cascade;`)
    this.addSql(`drop table if exists "interfacer_seller_tax_profile" cascade;`)
  }
}
