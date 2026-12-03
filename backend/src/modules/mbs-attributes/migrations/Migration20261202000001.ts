import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/**
 * Best for gains "anytime" (owner, 2026-12-02: the Calm gummy's pouch
 * says "Anytime use"). Widens the check constraint only; no data change.
 * Railway doesn't run migrations: apply by hand at deploy.
 */
export class Migration20261202000001 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table "product_attributes" drop constraint if exists "product_attributes_best_for_check";`);
    this.addSql(`alter table "product_attributes" add constraint "product_attributes_best_for_check" check ("best_for" in ('day', 'evening', 'night', 'anytime'));`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "product_attributes" drop constraint if exists "product_attributes_best_for_check";`);
    this.addSql(`alter table "product_attributes" add constraint "product_attributes_best_for_check" check ("best_for" in ('day', 'evening', 'night'));`);
  }

}
