-- VITRANO D1 schema expansion for Neon -> D1 data migration.
-- Additive migration. Keep Neon as the source of truth until Cloudflare API tests pass.
-- Existing D1 seed rows are preserved; no existing business rows are deleted.

ALTER TABLE suppliers ADD COLUMN messenger TEXT;
ALTER TABLE suppliers ADD COLUMN notes TEXT;
ALTER TABLE suppliers ADD COLUMN min_order_items INTEGER;
ALTER TABLE suppliers ADD COLUMN updated_at TEXT;

ALTER TABLE customers ADD COLUMN auth_user_id TEXT;
ALTER TABLE customers ADD COLUMN updated_at TEXT;
ALTER TABLE customers ADD COLUMN password_hash TEXT;
ALTER TABLE customers ADD COLUMN session_token_hash TEXT;
ALTER TABLE customers ADD COLUMN session_expires_at TEXT;

ALTER TABLE customer_addresses ADD COLUMN label TEXT NOT NULL DEFAULT 'Адреса доставки';
ALTER TABLE customer_addresses ADD COLUMN full_name TEXT NOT NULL DEFAULT '';
ALTER TABLE customer_addresses ADD COLUMN region TEXT NOT NULL DEFAULT '';
ALTER TABLE customer_addresses ADD COLUMN updated_at TEXT;

ALTER TABLE orders ADD COLUMN carrier TEXT;
ALTER TABLE orders ADD COLUMN city TEXT;
ALTER TABLE orders ADD COLUMN branch TEXT;
ALTER TABLE orders ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'not_shipped';
ALTER TABLE orders ADD COLUMN customer_notes TEXT;
ALTER TABLE orders ADD COLUMN admin_notes TEXT;
ALTER TABLE orders ADD COLUMN region TEXT;
ALTER TABLE orders ADD COLUMN archived_at TEXT;
ALTER TABLE orders ADD COLUMN attribution_source TEXT;
ALTER TABLE orders ADD COLUMN attribution_medium TEXT;
ALTER TABLE orders ADD COLUMN attribution_campaign TEXT;
ALTER TABLE orders ADD COLUMN attribution_landing_page TEXT;

ALTER TABLE products ADD COLUMN promo_price REAL;
ALTER TABLE products ADD COLUMN promotion_start TEXT;
ALTER TABLE products ADD COLUMN promotion_end TEXT;

ALTER TABLE promotions ADD COLUMN created_at TEXT;

ALTER TABLE audit_log ADD COLUMN actor_user_id TEXT;

CREATE TABLE IF NOT EXISTS product_categories (
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(product_id, category_id),
  FOREIGN KEY(product_id) REFERENCES products(id) ON DELETE CASCADE,
  FOREIGN KEY(category_id) REFERENCES categories(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS customer_sessions (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(customer_id) REFERENCES customers(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS order_idempotency_keys (
  idempotency_key TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS pwa_installs (
  installation_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  first_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  source TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS site_analytics_events (
  id INTEGER PRIMARY KEY,
  visitor_hash TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('visit','registration')),
  page_path TEXT NOT NULL DEFAULT '/',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS support_chat_messages (
  id INTEGER PRIMARY KEY,
  conversation_hash TEXT NOT NULL,
  sender TEXT NOT NULL CHECK(sender IN ('customer','manager')),
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS storefront_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS admin_roles (
  user_id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK(role IN ('owner','admin','catalog_manager','order_manager','moderator')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Widen the reviews schema: production Neon uses published and permits anonymous reviews.
-- Preserve any existing D1 review rows during the rebuild.
CREATE TABLE reviews_new (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  customer_id TEXT,
  order_id TEXT,
  rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
  body TEXT NOT NULL DEFAULT '',
  images_json TEXT NOT NULL DEFAULT '[]',
  is_verified_purchase INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','approved','published','rejected')),
  admin_reply TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(product_id) REFERENCES products(id),
  FOREIGN KEY(customer_id) REFERENCES customers(id),
  FOREIGN KEY(order_id) REFERENCES orders(id)
);

INSERT INTO reviews_new(
  id,product_id,customer_id,order_id,rating,body,images_json,
  is_verified_purchase,status,admin_reply,created_at
)
SELECT
  id,product_id,customer_id,order_id,rating,body,images_json,
  is_verified_purchase,
  CASE status WHEN 'approved' THEN 'published' ELSE status END,
  admin_reply,created_at
FROM reviews;

DROP TABLE reviews;
ALTER TABLE reviews_new RENAME TO reviews;

CREATE INDEX IF NOT EXISTS product_categories_category_idx
  ON product_categories(category_id, product_id);
CREATE INDEX IF NOT EXISTS orders_status_created_idx
  ON orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS order_items_order_idx
  ON order_items(order_id);
CREATE INDEX IF NOT EXISTS analytics_created_idx
  ON site_analytics_events(created_at DESC);
CREATE INDEX IF NOT EXISTS support_chat_conversation_idx
  ON support_chat_messages(conversation_hash, id);
