CREATE TABLE user_passwords (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  kdf_version TEXT NOT NULL CHECK(kdf_version = 'pbkdf2-sha256-100000-v1'),
  salt TEXT NOT NULL CHECK(length(salt) = 32 AND salt NOT GLOB '*[^0-9a-f]*'),
  password_hash TEXT NOT NULL CHECK(length(password_hash) = 64 AND password_hash NOT GLOB '*[^0-9a-f]*'),
  revision TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  revoke_device_sessions INTEGER NOT NULL DEFAULT 1 CHECK(revoke_device_sessions IN (0, 1))
);

ALTER TABLE user_tokens ADD COLUMN device_id TEXT CHECK(device_id IS NULL OR length(device_id) = 36);
CREATE UNIQUE INDEX user_tokens_active_device ON user_tokens(user_id, device_id)
  WHERE device_id IS NOT NULL AND revoked_at_ms IS NULL;

CREATE TRIGGER user_passwords_revoke_sessions AFTER UPDATE ON user_passwords
WHEN NEW.revoke_device_sessions = 1
BEGIN
  UPDATE user_tokens SET revoked_at_ms = NEW.updated_at_ms
    WHERE user_id = NEW.user_id AND device_id IS NOT NULL AND revoked_at_ms IS NULL;
END;

CREATE TABLE auth_login_limits (
  key_hash TEXT PRIMARY KEY NOT NULL CHECK(length(key_hash) = 64),
  window_started_at_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK(attempts > 0)
);
CREATE INDEX auth_login_limits_window ON auth_login_limits(window_started_at_ms);
