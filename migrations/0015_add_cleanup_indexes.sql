-- Indizes für schnelle Ablauf- und Aufräum-Abfragen in D1 (ohne Full-Table-Scans bei Login, Suche und Cron-Cleanup).
-- Rein additiv und rückwärtskompatibel.
CREATE INDEX IF NOT EXISTS osm_development_write_operations_by_legacy_session
  ON osm_development_write_operations (legacy_session_hash)
  WHERE legacy_session_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS overpass_search_cooldowns_by_next_allowed
  ON overpass_search_cooldowns (next_allowed_at);

CREATE INDEX IF NOT EXISTS analysis_budget_reservations_by_created
  ON analysis_budget_reservations (created_at);
