-- Remember how the last notification to each browser went, so Send test can
-- report on this device and delivery problems can be looked up later.
ALTER TABLE push_subscriptions ADD COLUMN last_push_at TEXT;
ALTER TABLE push_subscriptions ADD COLUMN last_push_status INTEGER;
ALTER TABLE push_subscriptions ADD COLUMN last_push_error TEXT;
