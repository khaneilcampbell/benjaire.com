-- Loop download delivery (PASSION-001), D1 database "benjaire-delivery".
-- Stores only a keyed hash of the Stripe Checkout Session id (or Etsy code),
-- the product and counts. No names, emails, session ids or IP addresses.
-- Apply only after Khaneil approves creating the database:
--   npx wrangler d1 migrations apply benjaire-delivery --remote

CREATE TABLE IF NOT EXISTS delivery_grants (
  grant_hash  TEXT PRIMARY KEY CHECK (length(grant_hash) = 32),
  product     TEXT NOT NULL CHECK (product IN ('c01', 'personal', 'single')),
  source      TEXT NOT NULL CHECK (source IN ('stripe', 'etsy')),
  first_seen  INTEGER NOT NULL,          -- unix seconds the download page first opened
  page_views  INTEGER NOT NULL DEFAULT 0 -- times the download page was opened
);

CREATE TABLE IF NOT EXISTS delivery_downloads (
  grant_hash  TEXT NOT NULL REFERENCES delivery_grants (grant_hash),
  file_key    TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  last_at     INTEGER NOT NULL,
  PRIMARY KEY (grant_hash, file_key)
);
