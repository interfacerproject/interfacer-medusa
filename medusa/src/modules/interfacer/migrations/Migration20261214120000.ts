import { Migration } from "@mikro-orm/migrations"

// Services sold on their own: delivering one records a deliverService receipt.
export class Migration20261214120000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table if exists "interfacer_rea_receipt" drop constraint if exists "interfacer_rea_receipt_action_check";`)
    this.addSql(`alter table if exists "interfacer_rea_receipt" add constraint "interfacer_rea_receipt_action_check" check("action" in ('transfer', 'produce', 'deliverService'));`)
  }
  override async down(): Promise<void> {
    this.addSql(`alter table if exists "interfacer_rea_receipt" drop constraint if exists "interfacer_rea_receipt_action_check";`)
    this.addSql(`alter table if exists "interfacer_rea_receipt" add constraint "interfacer_rea_receipt_action_check" check("action" in ('transfer', 'produce'));`)
  }
}
