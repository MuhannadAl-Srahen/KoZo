-- KoZo's phone service (Cloudflare D1). One account per Steam ID; KoZo on the PC uploads
-- what the phone shows (parts) and applies what the phone changed (ops).

CREATE TABLE IF NOT EXISTS accounts (
  steam_id   TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- A signed-in PC or phone. Only a SHA-256 of its token is kept.
CREATE TABLE IF NOT EXISTS devices (
  id         TEXT PRIMARY KEY,
  steam_id   TEXT NOT NULL,
  kind       TEXT NOT NULL,          -- 'pc' | 'phone'
  name       TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS devices_by_account ON devices(steam_id);

-- What the phone shows, written by the PC: profile, library, list, deals, upcoming, now.
CREATE TABLE IF NOT EXISTS parts (
  steam_id   TEXT NOT NULL,
  part       TEXT NOT NULL,
  json       TEXT NOT NULL,
  hash       TEXT NOT NULL,
  rev        INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (steam_id, part)
);

-- Changes made on the phone, waiting for the PC. `id` is made on the phone, so a resend
-- is the same change.
CREATE TABLE IF NOT EXISTS ops (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL,
  steam_id   TEXT NOT NULL,
  type       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  applied_at INTEGER,
  result     TEXT,
  UNIQUE (steam_id, id)
);
CREATE INDEX IF NOT EXISTS ops_waiting ON ops(steam_id, applied_at, seq);

-- Covers the phone can't get from Steam (games with no Steam art, a picked cover, the avatar).
CREATE TABLE IF NOT EXISTS images (
  steam_id   TEXT NOT NULL,
  hash       TEXT NOT NULL,
  type       TEXT NOT NULL,
  bytes      BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (steam_id, hash)
);

-- A sign-in on its way through Steam (10 minutes).
CREATE TABLE IF NOT EXISTS logins (
  state    TEXT PRIMARY KEY,
  kind     TEXT NOT NULL,            -- 'pc' | 'phone'
  port     INTEGER,
  pc_state TEXT,
  expires  INTEGER NOT NULL
);

-- A one-use code a PC trades for its token (2 minutes).
CREATE TABLE IF NOT EXISTS codes (
  code_hash TEXT PRIMARY KEY,
  steam_id  TEXT NOT NULL,
  pc_state  TEXT NOT NULL,
  expires   INTEGER NOT NULL
);
