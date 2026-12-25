-- Migration 0015: intentionally changes nothing.
-- It used to seed Cursor Grok 4.7 models, but Cursor inference is blocked, so every request to them
-- would fail. The entry stays because databases that ran this branch already recorded it.
UPDATE model_mappings SET id = id WHERE 0;
