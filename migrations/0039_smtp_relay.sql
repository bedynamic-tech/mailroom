-- How outbound mail leaves Mailroom: Cloudflare Email Sending (the default)
-- or an SMTP relay. The relay password is write-only: the API never returns it.
ALTER TABLE global_settings ADD COLUMN send_method TEXT NOT NULL DEFAULT 'cloudflare'
  CHECK (send_method IN ('cloudflare', 'smtp'));
ALTER TABLE global_settings ADD COLUMN smtp_host TEXT;
ALTER TABLE global_settings ADD COLUMN smtp_port INTEGER;
ALTER TABLE global_settings ADD COLUMN smtp_security TEXT
  CHECK (smtp_security IS NULL OR smtp_security IN ('tls', 'starttls'));
ALTER TABLE global_settings ADD COLUMN smtp_username TEXT;
ALTER TABLE global_settings ADD COLUMN smtp_password TEXT;
