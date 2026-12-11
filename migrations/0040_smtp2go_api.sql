-- Relays can also be reached over an HTTP API with an API key instead of an
-- SMTP login. send_method stays 'smtp' for any relay; smtp_transport says how
-- to reach it. The API key is write-only, like the SMTP password.
ALTER TABLE global_settings ADD COLUMN smtp_transport TEXT NOT NULL DEFAULT 'smtp'
  CHECK (smtp_transport IN ('smtp', 'smtp2go_api'));
ALTER TABLE global_settings ADD COLUMN smtp2go_api_key TEXT;
