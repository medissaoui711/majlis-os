CREATE TABLE reviews (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 10 AND 2000),
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 10 AND 2000),
  council TEXT NOT NULL CHECK (council IN ('marketing', 'security')),
  stack_json TEXT NOT NULL CHECK (json_valid(stack_json)),
  status TEXT NOT NULL CHECK (status = 'intake'),
  experts_json TEXT NOT NULL CHECK (json_valid(experts_json)),
  created_at TEXT NOT NULL
);

CREATE INDEX reviews_created_at_idx ON reviews (created_at DESC);

CREATE TABLE idempotency_keys (
  key TEXT PRIMARY KEY NOT NULL CHECK (length(key) BETWEEN 8 AND 128),
  review_id TEXT NOT NULL UNIQUE REFERENCES reviews (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE INDEX idempotency_keys_review_id_idx ON idempotency_keys (review_id);
