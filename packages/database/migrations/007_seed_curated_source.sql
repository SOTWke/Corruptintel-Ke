-- Register the curated-file connector used by both the HTTP-triggered jobs
-- and the optional BullMQ worker.
INSERT INTO sources (name, publisher, source_type, tier, connector_key, country_id)
SELECT 'Curated MVP Document Set', 'CorruptIntel', 'media', 'TIER_3_JOURNALISM', 'curated_seed', c.id
FROM countries c
WHERE c.iso_code = 'KEN'
  AND NOT EXISTS (
    SELECT 1 FROM sources s WHERE s.connector_key = 'curated_seed'
  );
