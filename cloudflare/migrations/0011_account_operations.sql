CREATE TABLE account_operations (
  id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  result TEXT,
  owner TEXT,
  created_at INTEGER NOT NULL
);
