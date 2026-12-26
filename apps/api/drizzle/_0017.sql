-- Migration 0017: id of the model mapping that served each request.
-- `model` can hold the upstream name, which several mappings share. Older rows stay null.
ALTER TABLE requests ADD COLUMN mapping_id text;
