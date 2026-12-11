CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  company VARCHAR(40) NOT NULL DEFAULT 'Filial',
  external_id INTEGER NOT NULL,
  supplier_id INTEGER,
  brand TEXT NOT NULL,
  name TEXT NOT NULL,
  package TEXT,
  master_package TEXT,
  units_per_box INTEGER NOT NULL DEFAULT 1 CHECK (units_per_box > 0),
  sales_multiple INTEGER NOT NULL DEFAULT 1 CHECK (sales_multiple > 0),
  sales_multiple_branch_1 INTEGER CHECK (sales_multiple_branch_1 >= 0),
  sales_multiple_branch_3 INTEGER CHECK (sales_multiple_branch_3 >= 0),
  min_boxes INTEGER NOT NULL DEFAULT 1 CHECK (min_boxes > 0),
  unit_price NUMERIC(14,2) NOT NULL CHECK (unit_price >= 0),
  list_unit_price NUMERIC(14,2),
  retail_unit_price NUMERIC(14,2),
  network_unit_price NUMERIC(14,2),
  department_code INTEGER,
  department TEXT,
  section_code INTEGER,
  section TEXT,
  source_category TEXT,
  category VARCHAR(40) NOT NULL,
  ean TEXT,
  manufacturer_code TEXT,
  ncm_code TEXT,
  stock_units NUMERIC(14,2) NOT NULL DEFAULT 0,
  image_path TEXT,
  image_data BYTEA,
  image_mime VARCHAR(50),
  image_hidden BOOLEAN NOT NULL DEFAULT FALSE,
  image_updated_at TIMESTAMPTZ,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  price_date DATE,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company, external_id)
);

CREATE TABLE IF NOT EXISTS site_featured_products (
  position SMALLINT PRIMARY KEY CHECK (position BETWEEN 1 AND 30),
  product_id INTEGER NOT NULL UNIQUE REFERENCES products(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sales (
  id BIGSERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sold_at DATE NOT NULL,
  quantity NUMERIC(14,2) NOT NULL DEFAULT 0,
  revenue NUMERIC(14,2) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS customers (
  id BIGSERIAL PRIMARY KEY,
  external_id INTEGER,
  document VARCHAR(14) NOT NULL UNIQUE,
  person_type VARCHAR(4) NOT NULL CHECK (person_type IN ('CPF', 'CNPJ')),
  legal_name TEXT NOT NULL,
  trade_name TEXT,
  phone VARCHAR(11) NOT NULL,
  email TEXT NOT NULL,
  supabase_user_id UUID,
  password_hash TEXT,
  sales_channel VARCHAR(20) NOT NULL DEFAULT 'Varejo' CHECK (sales_channel IN ('Varejo', 'Redes')),
  postal_code VARCHAR(8),
  address_line TEXT,
  address_number TEXT,
  address_complement TEXT,
  neighborhood TEXT,
  city TEXT,
  state VARCHAR(2),
  registration_status VARCHAR(20) NOT NULL DEFAULT 'approved' CHECK (registration_status IN ('pending', 'approved')),
  approved_at TIMESTAMP,
  approved_by_staff_user_id BIGINT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  source VARCHAR(30) NOT NULL DEFAULT 'ecommerce',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS customer_carts (
  customer_id BIGINT PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  reminder_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS customer_cart_items (
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (customer_id, product_id)
);

CREATE TABLE IF NOT EXISTS orders (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id),
  status VARCHAR(30) NOT NULL DEFAULT 'analysis',
  winthor_order_number BIGINT,
  winthor_status_code VARCHAR(20),
  winthor_status_label VARCHAR(80),
  winthor_status_checked_at TIMESTAMP,
  winthor_entered_by_staff_user_id BIGINT,
  winthor_entered_at TIMESTAMP,
  payment_plan VARCHAR(30) NOT NULL DEFAULT 'avista',
  payment_plan_label VARCHAR(160),
  stock_branch INTEGER CHECK (stock_branch IN (1, 3)),
  total NUMERIC(14,2) NOT NULL,
  notes TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS order_items (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  boxes INTEGER NOT NULL CHECK (boxes > 0),
  units INTEGER NOT NULL CHECK (units > 0),
  units_per_box INTEGER NOT NULL,
  unit_price NUMERIC(14,2) NOT NULL,
  line_total NUMERIC(14,2) NOT NULL,
  is_gift BOOLEAN NOT NULL DEFAULT FALSE,
  campaign_code INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash CHAR(64) PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  expires_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS staff_users (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  supabase_user_id UUID,
  password_hash TEXT NOT NULL,
  role VARCHAR(20) NOT NULL CHECK (role IN ('ADMIN', 'COMERCIAL', 'MARKETING', 'TELEVENDAS', 'COBRANCA')),
  televendas_code INTEGER CHECK (televendas_code IS NULL OR televendas_code > 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash CHAR(64) PRIMARY KEY,
  staff_user_id BIGINT NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
  expires_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS banners (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  alt_text TEXT NOT NULL,
  image_path TEXT,
  image_data BYTEA,
  image_mime VARCHAR(50),
  mobile_image_path TEXT,
  mobile_image_data BYTEA,
  mobile_image_mime VARCHAR(50),
  target_url TEXT NOT NULL DEFAULT '#produtos',
  section_code INTEGER,
  destination_type VARCHAR(20) NOT NULL DEFAULT 'navigation' CHECK (destination_type IN ('navigation', 'sections', 'products', 'suppliers', 'campaigns')),
  destination_values INTEGER[] NOT NULL DEFAULT '{}',
  navigation_path TEXT NOT NULL DEFAULT '/#produtos',
  placement VARCHAR(20) NOT NULL DEFAULT 'hero' CHECK (placement IN ('hero', 'catalog')),
  position INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at TIMESTAMP,
  ends_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (image_path IS NOT NULL OR image_data IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS customer_commercial_conditions (
  customer_id BIGINT PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  credit_limit NUMERIC(14,2) NOT NULL DEFAULT 0,
  open_titles_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  open_orders_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  price_region INTEGER,
  stock_branch INTEGER CHECK (stock_branch IN (1, 3)),
  is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  allow_sales_multiple BOOLEAN NOT NULL DEFAULT TRUE,
  restricted_supplier_ids INTEGER[] NOT NULL DEFAULT '{}',
  payment_plans JSONB NOT NULL DEFAULT '[]'::jsonb,
  source_updated_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS coupons (
  id BIGSERIAL PRIMARY KEY,
  code VARCHAR(40) NOT NULL UNIQUE,
  description TEXT NOT NULL,
  discount_type VARCHAR(10) NOT NULL CHECK (discount_type IN ('fixed', 'percent')),
  discount_value NUMERIC(14,2) NOT NULL CHECK (discount_value > 0),
  scope_type VARCHAR(12) NOT NULL CHECK (scope_type IN ('order', 'products', 'suppliers', 'sections')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  max_uses INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
  max_uses_per_customer INTEGER DEFAULT 1 CHECK (max_uses_per_customer IS NULL OR max_uses_per_customer > 0),
  first_order_only BOOLEAN NOT NULL DEFAULT FALSE,
  exclude_network_customers BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  created_by_staff_user_id BIGINT REFERENCES staff_users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (discount_type <> 'percent' OR discount_value <= 100),
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);

CREATE TABLE IF NOT EXISTS coupon_targets (
  coupon_id BIGINT NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  target_value INTEGER NOT NULL,
  PRIMARY KEY (coupon_id, target_value)
);

CREATE TABLE IF NOT EXISTS order_coupons (
  order_id BIGINT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  coupon_id BIGINT REFERENCES coupons(id) ON DELETE SET NULL,
  code VARCHAR(40) NOT NULL,
  description TEXT NOT NULL,
  discount_type VARCHAR(10) NOT NULL,
  discount_value NUMERIC(14,2) NOT NULL,
  eligible_subtotal NUMERIC(14,2) NOT NULL,
  discount_amount NUMERIC(14,2) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_coupons_active_dates ON coupons(active, starts_at, ends_at);

CREATE TABLE IF NOT EXISTS customer_favorites (
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (customer_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_favorites_recent
  ON customer_favorites(customer_id, created_at DESC);

-- Snapshot leve do PCEST, separado por filial. O saldo disponivel e sempre
-- calculado como estoque total - reservado - bloqueado.
CREATE TABLE IF NOT EXISTS product_stocks (
  product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  branch INTEGER NOT NULL CHECK (branch IN (1, 3)),
  total_units NUMERIC(14,2) NOT NULL DEFAULT 0,
  reserved_units NUMERIC(14,2) NOT NULL DEFAULT 0,
  blocked_units NUMERIC(14,2) NOT NULL DEFAULT 0,
  available_units NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (available_units >= 0),
  source_updated_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (product_id, branch)
);

CREATE TABLE IF NOT EXISTS stock_sync_state (
  branch INTEGER PRIMARY KEY CHECK (branch IN (1, 3)),
  source_updated_at TIMESTAMPTZ NOT NULL,
  source_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Preços da PCTABPR por região (NUMREGIAO). price_1..price_7 = PTABELA1..PTABELA7;
-- a coluna usada em cada pedido vem do NUMPR do plano de pagamento (PCPLPAG).
CREATE TABLE IF NOT EXISTS region_prices (
  region INTEGER NOT NULL,
  product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  price_1 NUMERIC(14,6),
  price_2 NUMERIC(14,6),
  price_3 NUMERIC(14,6),
  price_4 NUMERIC(14,6),
  price_5 NUMERIC(14,6),
  price_6 NUMERIC(14,6),
  price_7 NUMERIC(14,6),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (region, product_id)
);
CREATE INDEX IF NOT EXISTS idx_region_prices_product ON region_prices(product_id);

-- Campanhas comerciais autorizadas para o canal do e-commerce. O sistema
-- comercial continua sendo a fonte oficial e a sincronização é
-- sempre tratada como um snapshot completo.
CREATE TABLE IF NOT EXISTS discount_campaigns (
  id BIGSERIAL PRIMARY KEY,
  external_id INTEGER NOT NULL UNIQUE,
  description TEXT NOT NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NOT NULL,
  branch_code TEXT,
  uses_product_family BOOLEAN NOT NULL DEFAULT FALSE,
  customer_restricted BOOLEAN NOT NULL DEFAULT FALSE,
  origin VARCHAR(12) NOT NULL DEFAULT 'winthor',
  name VARCHAR(160),
  rule_type VARCHAR(12) NOT NULL DEFAULT 'percent',
  scope_type VARCHAR(12) NOT NULL DEFAULT 'products',
  target_values INTEGER[] NOT NULL DEFAULT '{}',
  reward_product_codes INTEGER[] NOT NULL DEFAULT '{}',
  reward_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  allow_repeat BOOLEAN NOT NULL DEFAULT FALSE,
  discount_value NUMERIC(14,2) NOT NULL DEFAULT 0,
  customer_limit NUMERIC(18,6),
  customer_limit_basis VARCHAR(8) NOT NULL DEFAULT 'units',
  total_limit NUMERIC(18,6),
  total_limit_basis VARCHAR(8) NOT NULL DEFAULT 'units',
  threshold_basis VARCHAR(8) NOT NULL DEFAULT 'units',
  threshold_quantity INTEGER NOT NULL DEFAULT 1,
  buy_quantity INTEGER NOT NULL DEFAULT 1,
  free_quantity INTEGER NOT NULL DEFAULT 1,
  allowed_customer_ids INTEGER[] NOT NULL DEFAULT '{}',
  allowed_cities TEXT[] NOT NULL DEFAULT '{}',
  exclude_network_customers BOOLEAN NOT NULL DEFAULT TRUE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  source_updated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS discount_campaign_products (
  campaign_id BIGINT NOT NULL REFERENCES discount_campaigns(id) ON DELETE CASCADE,
  product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL DEFAULT 0,
  registered_product_code INTEGER NOT NULL,
  product_origin VARCHAR(20) NOT NULL DEFAULT 'CADASTRADO',
  min_quantity INTEGER NOT NULL DEFAULT 1 CHECK (min_quantity > 0),
  max_quantity INTEGER,
  discount_percent NUMERIC(8,4) NOT NULL CHECK (discount_percent >= 0 AND discount_percent <= 100),
  discount_type TEXT,
  PRIMARY KEY (campaign_id, product_id, sequence)
);

CREATE TABLE IF NOT EXISTS discount_campaign_usage (
  order_item_id BIGINT NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  campaign_code INTEGER NOT NULL,
  customer_external_id INTEGER NOT NULL,
  quantity_units INTEGER NOT NULL CHECK (quantity_units > 0),
  units_per_box INTEGER NOT NULL CHECK (units_per_box > 0),
  released_units INTEGER NOT NULL DEFAULT 0 CHECK (released_units >= 0 AND released_units <= quantity_units),
  discount_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (order_item_id,campaign_code)
);
CREATE INDEX IF NOT EXISTS idx_discount_campaign_usage_campaign
  ON discount_campaign_usage(campaign_code,customer_external_id);
CREATE INDEX IF NOT EXISTS idx_discount_campaign_usage_order
  ON discount_campaign_usage(order_id);

-- Quando uma campanha possui linhas aqui, somente estes CODCLI podem
-- visualizá-la e receber seus descontos. Sem linhas, a campanha é geral para
-- os clientes elegíveis do e-commerce.
CREATE TABLE IF NOT EXISTS discount_campaign_customers (
  campaign_id BIGINT NOT NULL REFERENCES discount_campaigns(id) ON DELETE CASCADE,
  customer_external_id INTEGER NOT NULL CHECK (customer_external_id > 0),
  PRIMARY KEY (campaign_id, customer_external_id)
);

CREATE INDEX IF NOT EXISTS idx_discount_campaigns_period
  ON discount_campaigns(active, starts_on, ends_on);
CREATE INDEX IF NOT EXISTS idx_discount_campaign_products_product
  ON discount_campaign_products(product_id, campaign_id);
CREATE INDEX IF NOT EXISTS idx_discount_campaign_customers_customer
  ON discount_campaign_customers(customer_external_id, campaign_id);

CREATE TABLE IF NOT EXISTS product_sync_runs (
  id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at TIMESTAMP,
  source_count INTEGER NOT NULL DEFAULT 0,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  deactivated_count INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'running',
  details TEXT
);

CREATE TABLE IF NOT EXISTS catalog_categories (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(80) NOT NULL UNIQUE,
  position INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by BIGINT REFERENCES staff_users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS product_categories (
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  category_id BIGINT NOT NULL REFERENCES catalog_categories(id) ON DELETE CASCADE,
  assigned_by BIGINT REFERENCES staff_users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (product_id, category_id)
);

CREATE TABLE IF NOT EXISTS app_settings (
  key VARCHAR(100) PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS institutional_page (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  hero_title TEXT NOT NULL,
  hero_subtitle TEXT NOT NULL,
  history_title TEXT NOT NULL,
  history_text TEXT NOT NULL,
  values_title TEXT NOT NULL,
  values_text TEXT NOT NULL,
  hero_image_data BYTEA,
  hero_image_mime VARCHAR(50),
  history_image_data BYTEA,
  history_image_mime VARCHAR(50),
  updated_by BIGINT REFERENCES staff_users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_products_active_category ON products(active, category);
CREATE INDEX IF NOT EXISTS idx_sales_product_date ON sales(product_id, sold_at);
CREATE INDEX IF NOT EXISTS idx_customers_document ON customers(document);
CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);
CREATE INDEX IF NOT EXISTS idx_sessions_customer ON sessions(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_customer_date ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_items_product_id ON order_items(product_id);
CREATE INDEX IF NOT EXISTS idx_product_stocks_branch ON product_stocks(branch, product_id);
CREATE INDEX IF NOT EXISTS idx_staff_sessions_user ON staff_sessions(staff_user_id);
CREATE INDEX IF NOT EXISTS idx_banners_active_position ON banners(active, position);
CREATE INDEX IF NOT EXISTS idx_customer_cart_items_customer ON customer_cart_items(customer_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_customer_carts_updated ON customer_carts(updated_at);
CREATE INDEX IF NOT EXISTS idx_product_categories_category ON product_categories(category_id, product_id);
CREATE INDEX IF NOT EXISTS idx_product_categories_product ON product_categories(product_id, category_id);
CREATE TABLE IF NOT EXISTS supplier_logos (
  supplier_id INTEGER PRIMARY KEY,
  image_data BYTEA,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Cashback: a campanha guarda as regras publicadas; cada pedido guarda uma
-- fotografia dessas regras em seus lançamentos para não reescrever o passado.
CREATE TABLE IF NOT EXISTS cashback_campaigns (
  id BIGSERIAL PRIMARY KEY,
  internal_name VARCHAR(160) NOT NULL,
  title VARCHAR(160) NOT NULL,
  budget NUMERIC(14,2) NOT NULL CHECK (budget > 0),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  state VARCHAR(12) NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','active','paused','ended')),
  customer_codes INTEGER[] NOT NULL DEFAULT '{}',
  earn_scope VARCHAR(16) NOT NULL DEFAULT 'all' CHECK (earn_scope IN ('all','products','suppliers','departments','sections')),
  earn_values TEXT[] NOT NULL DEFAULT '{}',
  excluded_product_codes INTEGER[] NOT NULL DEFAULT '{}',
  exclude_network_customers BOOLEAN NOT NULL DEFAULT TRUE,
  exclude_club_discount BOOLEAN NOT NULL DEFAULT TRUE,
  exclude_coupon BOOLEAN NOT NULL DEFAULT TRUE,
  earn_type VARCHAR(16) NOT NULL DEFAULT 'percent' CHECK (earn_type IN ('percent','per_order','per_unit','per_box')),
  earn_value NUMERIC(14,4) NOT NULL CHECK (earn_value > 0),
  minimum_quantity INTEGER NOT NULL DEFAULT 1 CHECK (minimum_quantity > 0),
  minimum_scope VARCHAR(12) NOT NULL DEFAULT 'eligible' CHECK (minimum_scope IN ('eligible','cart')),
  cap_per_order NUMERIC(14,2),
  cap_per_customer NUMERIC(14,2),
  delay_days INTEGER NOT NULL DEFAULT 15 CHECK (delay_days BETWEEN 0 AND 365),
  box_fractional BOOLEAN NOT NULL DEFAULT FALSE,
  combine_skus BOOLEAN NOT NULL DEFAULT FALSE,
  allow_stack BOOLEAN NOT NULL DEFAULT FALSE,
  validity_days INTEGER NOT NULL DEFAULT 90 CHECK (validity_days BETWEEN 1 AND 730),
  spend_scope VARCHAR(16) NOT NULL DEFAULT 'all' CHECK (spend_scope IN ('all','products','suppliers','departments','sections')),
  spend_values TEXT[] NOT NULL DEFAULT '{}',
  min_redeem_order NUMERIC(14,2) NOT NULL DEFAULT 0,
  max_redeem_percent NUMERIC(5,2) NOT NULL DEFAULT 20 CHECK (max_redeem_percent BETWEEN 0 AND 100),
  max_redeem_amount NUMERIC(14,2),
  version INTEGER NOT NULL DEFAULT 1,
  created_by BIGINT REFERENCES staff_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS idx_cashback_campaigns_live ON cashback_campaigns(state, starts_at, ends_at);

CREATE TABLE IF NOT EXISTS cashback_awards (
  id BIGSERIAL PRIMARY KEY,
  campaign_id BIGINT NOT NULL REFERENCES cashback_campaigns(id),
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  order_item_id BIGINT NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  product_code INTEGER NOT NULL,
  ordered_units INTEGER NOT NULL CHECK (ordered_units > 0),
  planned_amount NUMERIC(14,2) NOT NULL CHECK (planned_amount >= 0),
  confirmed_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  remaining_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  reversed_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','available','cancelled','expired','review','adjusted')),
  invoice_at TIMESTAMPTZ,
  available_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  rules_snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (campaign_id, order_item_id)
);
CREATE INDEX IF NOT EXISTS idx_cashback_awards_customer ON cashback_awards(customer_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_cashback_awards_order ON cashback_awards(order_id);
CREATE INDEX IF NOT EXISTS idx_cashback_awards_due ON cashback_awards(status, available_at);

CREATE TABLE IF NOT EXISTS cashback_redemptions (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  award_id BIGINT NOT NULL REFERENCES cashback_awards(id),
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  status VARCHAR(12) NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','spent','released')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (order_id, award_id)
);
CREATE INDEX IF NOT EXISTS idx_cashback_redemptions_order ON cashback_redemptions(order_id);

CREATE TABLE IF NOT EXISTS cashback_order_discounts (
  order_item_id BIGINT PRIMARY KEY REFERENCES order_items(id) ON DELETE CASCADE,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0)
);
CREATE INDEX IF NOT EXISTS idx_cashback_order_discounts_order ON cashback_order_discounts(order_id);

CREATE TABLE IF NOT EXISTS cashback_manual_reviews (
  id BIGSERIAL PRIMARY KEY,
  award_id BIGINT NOT NULL REFERENCES cashback_awards(id),
  customer_id BIGINT NOT NULL REFERENCES customers(id),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  reason TEXT NOT NULL,
  resolved_at TIMESTAMPTZ,
  resolved_by BIGINT REFERENCES staff_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (award_id, reason)
);
