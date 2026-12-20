-- v16: disjoint auto-selection and per-bot profiles/styles.
-- auto_select_disjoint = 1 -> the daily review never picks a coin another
-- running bot already holds, so two bots on the same strategy trade two
-- non-overlapping universes.
ALTER TABLE bots ADD COLUMN auto_select_disjoint INTEGER DEFAULT 0;
