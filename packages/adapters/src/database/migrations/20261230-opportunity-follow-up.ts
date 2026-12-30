import { sql, type Kysely } from "kysely";

/** Keeps one reminder slot on the original account/posting reservation. Historical sends stay unscheduled. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE opportunity_delivery_items
      ADD COLUMN follow_up_due_at timestamptz,
      ADD COLUMN follow_up_delivery_id uuid REFERENCES opportunity_deliveries(id),
      ADD CONSTRAINT distinct_follow_up CHECK (
        follow_up_delivery_id IS NULL OR (follow_up_due_at IS NOT NULL AND follow_up_delivery_id <> delivery_id)
      );
    CREATE INDEX delivery_items_original_idx ON opportunity_delivery_items(delivery_id);
    CREATE INDEX delivery_items_follow_up_idx ON opportunity_delivery_items(follow_up_delivery_id)
      WHERE follow_up_delivery_id IS NOT NULL;
    ALTER TABLE opportunity_feedback DROP CONSTRAINT opportunity_feedback_value_check,
      ADD CONSTRAINT opportunity_feedback_value_check CHECK(value IN ('relevant','applied','hidden','none'));
  `.execute(db);
}
