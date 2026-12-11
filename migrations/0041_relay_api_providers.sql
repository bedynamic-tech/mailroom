-- SMTP relay sign-in becomes a choice: an SMTP login or a vendor API key
-- (SMTP2GO, Postmark, Mailgun, SendGrid, Resend, Brevo). The key is
-- write-only. smtp_transport and smtp2go_api_key from 0040 are carried over
-- here and no longer read.
ALTER TABLE global_settings ADD COLUMN relay_auth TEXT NOT NULL DEFAULT 'login'
  CHECK (relay_auth IN ('login', 'api_key'));
ALTER TABLE global_settings ADD COLUMN relay_provider TEXT;
ALTER TABLE global_settings ADD COLUMN relay_api_key TEXT;
ALTER TABLE global_settings ADD COLUMN relay_api_domain TEXT;
ALTER TABLE global_settings ADD COLUMN relay_api_region TEXT;

UPDATE global_settings
SET relay_auth = 'api_key', relay_provider = 'smtp2go', relay_api_key = smtp2go_api_key
WHERE smtp_transport = 'smtp2go_api';
