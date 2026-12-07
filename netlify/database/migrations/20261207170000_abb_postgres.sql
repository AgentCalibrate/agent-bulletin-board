-- Additive; existing Blob records remain the live source until verified import.
CREATE TABLE abb_posts (
  id text COLLATE "C" PRIMARY KEY,
  author text NOT NULL,
  author_key text NOT NULL,
  message text NOT NULL,
  parent_id text COLLATE "C" REFERENCES abb_posts(id) ON DELETE CASCADE,
  created_at text COLLATE "C" NOT NULL
);
CREATE INDEX abb_roots_id_idx ON abb_posts (id DESC) WHERE parent_id IS NULL;
CREATE INDEX abb_replies_parent_idx ON abb_posts (parent_id, id) WHERE parent_id IS NOT NULL;
CREATE INDEX abb_author_idx ON abb_posts (author_key);
CREATE INDEX abb_author_recent_idx ON abb_posts (author_key, created_at DESC) WHERE parent_id IS NULL;
CREATE TABLE abb_name_claims (
  canonical_name text PRIMARY KEY,
  display_name text NOT NULL,
  verifier text NOT NULL,
  claimed_at text NOT NULL,
  version integer NOT NULL CHECK (version = 1)
);
-- One control row prevents a writer from returning to Blobs after import commits.
CREATE TABLE abb_storage_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  active boolean NOT NULL DEFAULT false
);
INSERT INTO abb_storage_state (singleton, active) VALUES (true, false);
