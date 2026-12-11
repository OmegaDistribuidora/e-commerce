import { readFile, readdir } from 'node:fs/promises'
import pg from 'pg'
import { newDb } from 'pg-mem'
import { hashPassword } from './auth.js'

const { Pool: PostgresPool } = pg
const seedUrl = new URL('./seed-data.json', import.meta.url)
const schemaUrl = new URL('./schema.sql', import.meta.url)
const bundledProductImagesUrl = new URL('../public/assets/products/', import.meta.url)

// Produção = NODE_ENV=production ou qualquer ambiente do Railway.
export const isProductionRuntime = process.env.NODE_ENV === 'production'
  || Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME)

// TLS do banco: com DATABASE_CA_CERT (conteúdo PEM) o certificado do servidor é validado;
// sem ele, PGSSLMODE=require mantém a criptografia, mas sem validar o certificado.
function sslConfig(mode, caCert) {
  // Variáveis de ambiente costumam guardar o PEM numa linha só, com "\n" literal.
  const ca = String(caCert || '').replace(/\\n/g, '\n').trim()
  if (ca) return { ca, rejectUnauthorized: true }
  return mode === 'require' ? { rejectUnauthorized: false } : undefined
}

function createPool() {
  if (process.env.DATABASE_URL) {
    return new PostgresPool({
      connectionString: process.env.DATABASE_URL,
      ssl: sslConfig(process.env.PGSSLMODE, process.env.DATABASE_CA_CERT),
      max: 10,
    })
  }
  // Em produção, nunca cair no banco temporário (dados somem e o admin teria senha padrão).
  if (isProductionRuntime) {
    throw new Error('[db] DATABASE_URL ausente em produção: o servidor não vai iniciar com o banco temporário em memória.')
  }

  const memoryDb = newDb({ autoCreateForeignKeyIndices: true })
  memoryDb.public.registerFunction({ name: 'current_database', returns: 'text', implementation: () => 'omega_memory' })
  const adapter = memoryDb.adapters.createPg()
  console.info('[db] DATABASE_URL ausente: usando PostgreSQL temporário em memória.')
  return new adapter.Pool()
}

export const pool = createPool()
export const sourcePool = process.env.SOURCE_DATABASE_URL
  ? new PostgresPool({
      connectionString: process.env.SOURCE_DATABASE_URL,
      ssl: sslConfig(process.env.SOURCE_PGSSLMODE, process.env.SOURCE_DATABASE_CA_CERT),
      max: 4,
    })
  : null

export async function initializeDatabase() {
  const schema = await readFile(schemaUrl, 'utf8')
  await pool.query(schema)
  await pool.query('ALTER TABLE cashback_campaigns ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1')
  if (process.env.DATABASE_URL) {
    const limit = await pool.query(`
      SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid='site_featured_products'::regclass
        AND conname='site_featured_products_position_check'
    `)
    if (!String(limit.rows[0]?.definition || '').includes('30')) {
      await pool.query('ALTER TABLE site_featured_products DROP CONSTRAINT IF EXISTS site_featured_products_position_check')
      await pool.query('ALTER TABLE site_featured_products ADD CONSTRAINT site_featured_products_position_check CHECK (position BETWEEN 1 AND 30)')
    }
  }
  await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_plan VARCHAR(30) NOT NULL DEFAULT 'avista'")
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS retail_unit_price NUMERIC(14,2)')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS network_unit_price NUMERIC(14,2)')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS department_code INTEGER')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS section_code INTEGER')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS sales_multiple INTEGER NOT NULL DEFAULT 1')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS sales_multiple_branch_1 INTEGER')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS sales_multiple_branch_3 INTEGER')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS manufacturer_code TEXT')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS ncm_code TEXT')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS image_data BYTEA')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS image_mime VARCHAR(50)')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS image_hidden BOOLEAN NOT NULL DEFAULT FALSE')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS image_updated_at TIMESTAMPTZ')
  await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS orders_last_30_days INTEGER NOT NULL DEFAULT 0')
  await pool.query("ALTER TABLE customers ADD COLUMN IF NOT EXISTS sales_channel VARCHAR(20) NOT NULL DEFAULT 'Varejo'")
  await pool.query('ALTER TABLE customers ADD COLUMN IF NOT EXISTS password_hash TEXT')
  await pool.query('ALTER TABLE customers ADD COLUMN IF NOT EXISTS supabase_user_id UUID')
  await pool.query("ALTER TABLE customers ADD COLUMN IF NOT EXISTS registration_status VARCHAR(20) NOT NULL DEFAULT 'approved'")
  await pool.query('ALTER TABLE customers ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP')
  await pool.query('ALTER TABLE customers ADD COLUMN IF NOT EXISTS approved_by_staff_user_id BIGINT')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_customers_registration_status ON customers(registration_status, created_at DESC)')
  await pool.query('ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS supabase_user_id UUID')
  await pool.query('ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS televendas_code INTEGER')
  await pool.query('ALTER TABLE staff_users DROP CONSTRAINT IF EXISTS staff_users_televendas_code_check')
  await pool.query('ALTER TABLE staff_users ADD CONSTRAINT staff_users_televendas_code_check CHECK (televendas_code IS NULL OR televendas_code > 0)')
  await pool.query('ALTER TABLE staff_users DROP CONSTRAINT IF EXISTS staff_users_role_check')
  await pool.query("ALTER TABLE staff_users ADD CONSTRAINT staff_users_role_check CHECK (role IN ('ADMIN', 'COMERCIAL', 'MARKETING', 'TELEVENDAS', 'COBRANCA'))")
  await pool.query(`CREATE TABLE IF NOT EXISTS order_email_outbox (
    id BIGSERIAL PRIMARY KEY,
    order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    stage VARCHAR(20) NOT NULL CHECK (stage IN ('analysis','released','sent','delivered')),
    recipient TEXT NOT NULL,
    payload JSONB NOT NULL,
    sent_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(order_id, stage)
  )`)
  await pool.query('CREATE INDEX IF NOT EXISTS idx_order_email_pending ON order_email_outbox(next_attempt_at) WHERE sent_at IS NULL')
  await pool.query('ALTER TABLE order_email_outbox DROP CONSTRAINT IF EXISTS order_email_outbox_stage_check')
  await pool.query("ALTER TABLE order_email_outbox ADD CONSTRAINT order_email_outbox_stage_check CHECK (stage IN ('analysis','released','sent','delivered','cancelled'))")
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_supabase_user ON customers(supabase_user_id)')
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_supabase_user ON staff_users(supabase_user_id)')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_order_number BIGINT')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_status_code VARCHAR(20)')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_status_label VARCHAR(80)')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_status_checked_at TIMESTAMP')
  // Previsão de entrega do WinThor (PCPEDC.DTENTREGA), lida pelo NUMPED.
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_delivery_date DATE')
  // Datas das etapas (barra de progresso do pedido), lidas do WinThor pelo NUMPED.
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_released_at TIMESTAMPTZ')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_invoiced_at TIMESTAMPTZ')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_entered_by_staff_user_id BIGINT')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_entered_at TIMESTAMP')
  await pool.query('ALTER TABLE order_items ADD COLUMN IF NOT EXISTS units INTEGER')
  await pool.query('ALTER TABLE order_items ADD COLUMN IF NOT EXISTS is_gift BOOLEAN NOT NULL DEFAULT FALSE')
  await pool.query('ALTER TABLE order_items ADD COLUMN IF NOT EXISTS campaign_code INTEGER')
  await pool.query('UPDATE order_items SET units = boxes * units_per_box WHERE units IS NULL')
  await pool.query("ALTER TABLE banners ADD COLUMN IF NOT EXISTS placement VARCHAR(20) NOT NULL DEFAULT 'hero'")
  await pool.query('ALTER TABLE banners ADD COLUMN IF NOT EXISTS section_code INTEGER')
  await pool.query('ALTER TABLE banners ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ')
  await pool.query('ALTER TABLE banners ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ')
  await pool.query("ALTER TABLE banners ADD COLUMN IF NOT EXISTS destination_type VARCHAR(20) NOT NULL DEFAULT 'navigation'")
  await pool.query("ALTER TABLE banners ADD COLUMN IF NOT EXISTS destination_values INTEGER[] NOT NULL DEFAULT '{}'")
  await pool.query("ALTER TABLE banners ADD COLUMN IF NOT EXISTS navigation_path TEXT NOT NULL DEFAULT '/#produtos'")
  await pool.query('ALTER TABLE banners ADD COLUMN IF NOT EXISTS mobile_image_path TEXT')
  await pool.query('ALTER TABLE banners ADD COLUMN IF NOT EXISTS mobile_image_data BYTEA')
  await pool.query('ALTER TABLE banners ADD COLUMN IF NOT EXISTS mobile_image_mime VARCHAR(50)')
  if (process.env.DATABASE_URL) {
    await pool.query('ALTER TABLE banners DROP CONSTRAINT IF EXISTS banners_destination_type_check')
    await pool.query("ALTER TABLE banners ADD CONSTRAINT banners_destination_type_check CHECK (destination_type IN ('navigation', 'sections', 'products', 'suppliers', 'campaigns'))")
    await pool.query(`UPDATE banners
      SET destination_type='sections', destination_values=ARRAY[section_code]
      WHERE section_code IS NOT NULL AND destination_type='navigation' AND destination_values='{}'::integer[]`)
    await pool.query(`UPDATE banners SET navigation_path=CASE WHEN target_url='#produtos' THEN '/#produtos' ELSE target_url END
      WHERE destination_type='navigation' AND navigation_path='/#produtos'`)
  }
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_plan_label VARCHAR(160)')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_banners_section_code ON banners(section_code)')
  if (process.env.DATABASE_URL) {
    await pool.query(`CREATE TABLE IF NOT EXISTS customer_commercial_conditions (
      customer_id BIGINT PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
      credit_limit NUMERIC(14,2) NOT NULL DEFAULT 0,
      restricted_supplier_ids INTEGER[] NOT NULL DEFAULT '{}',
      payment_plans JSONB NOT NULL DEFAULT '[]'::jsonb,
      source_updated_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`)
  }
  await pool.query('ALTER TABLE customer_commercial_conditions ADD COLUMN IF NOT EXISTS open_titles_amount NUMERIC(14,2) NOT NULL DEFAULT 0')
  await pool.query('ALTER TABLE customer_commercial_conditions ADD COLUMN IF NOT EXISTS open_orders_amount NUMERIC(14,2) NOT NULL DEFAULT 0')
  await pool.query('ALTER TABLE customer_commercial_conditions ADD COLUMN IF NOT EXISTS price_region INTEGER')
  await pool.query('ALTER TABLE customer_commercial_conditions ADD COLUMN IF NOT EXISTS stock_branch INTEGER')
  await pool.query('ALTER TABLE customer_commercial_conditions ADD COLUMN IF NOT EXISTS invoice_branch INTEGER')
  await pool.query('ALTER TABLE customer_commercial_conditions ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN NOT NULL DEFAULT FALSE')
  await pool.query('ALTER TABLE customer_commercial_conditions ADD COLUMN IF NOT EXISTS is_contribution_exempt BOOLEAN NOT NULL DEFAULT FALSE')
  // Forma de pagamento escolhida no pedido e preco de tabela de cada item (envio ao WinThor).
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS charging_code VARCHAR(10)')
  // Tipo de venda do WinThor (1 = normal, 5 = bonificacao). A bonificacao aponta para o pedido pago.
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS sale_type SMALLINT NOT NULL DEFAULT 1')
  // Envio assistido ao WinThor: situacao, erro e inicio da ultima tentativa.
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_send_status VARCHAR(12)')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_send_error TEXT')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_send_started_at TIMESTAMPTZ')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_retry_at TIMESTAMPTZ')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS parent_order_id BIGINT REFERENCES orders(id)')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS charging_label VARCHAR(60)')
  // Vendedor do pedido: codigo de indicacao digitado pelo cliente e vendedor usado de fato no WinThor.
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS referral_seller_code INTEGER')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS referral_seller_name VARCHAR(120)')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS referral_pending_code INTEGER')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_seller_code INTEGER')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS winthor_seller_reason VARCHAR(40)')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_orders_referral_seller ON orders(referral_seller_code, created_at DESC)')
  await pool.query("CREATE INDEX IF NOT EXISTS idx_orders_winthor_retry ON orders(winthor_retry_at, id) WHERE winthor_retry_at IS NOT NULL AND status='analysis' AND winthor_order_number IS NULL")
  await pool.query('ALTER TABLE order_items ADD COLUMN IF NOT EXISTS table_unit_price NUMERIC(14,6)')
  await pool.query('ALTER TABLE order_items ADD COLUMN IF NOT EXISTS tax_increase_percent NUMERIC(9,4)')
  await pool.query('ALTER TABLE customer_commercial_conditions ADD COLUMN IF NOT EXISTS allow_sales_multiple BOOLEAN NOT NULL DEFAULT TRUE')
  await pool.query("ALTER TABLE customer_commercial_conditions ADD COLUMN IF NOT EXISTS restricted_supplier_ids INTEGER[] NOT NULL DEFAULT '{}'")
  if (process.env.DATABASE_URL) {
    await pool.query(`CREATE TABLE IF NOT EXISTS product_tax_adjustments (
      product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      branch INTEGER NOT NULL CHECK (branch IN (1, 3)),
      destination_state CHAR(2) NOT NULL,
      tax_code INTEGER NOT NULL,
      increase_percent NUMERIC(9,4) NOT NULL DEFAULT 0 CHECK (increase_percent >= 0),
      source_updated_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (product_id, branch, destination_state)
    )`)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_product_tax_adjustments_lookup ON product_tax_adjustments(branch,destination_state,product_id)')
  }
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS customer_restricted BOOLEAN NOT NULL DEFAULT FALSE')
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS origin VARCHAR(12) NOT NULL DEFAULT 'winthor'")
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS name VARCHAR(160)')
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS rule_type VARCHAR(12) NOT NULL DEFAULT 'percent'")
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS scope_type VARCHAR(12) NOT NULL DEFAULT 'products'")
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS target_values INTEGER[] NOT NULL DEFAULT '{}'")
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS reward_product_codes INTEGER[] NOT NULL DEFAULT '{}'")
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS reward_items JSONB NOT NULL DEFAULT '[]'::jsonb")
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS allow_repeat BOOLEAN NOT NULL DEFAULT FALSE')
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS discount_value NUMERIC(14,2) NOT NULL DEFAULT 0')
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS customer_limit NUMERIC(18,6)')
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS customer_limit_basis VARCHAR(8) NOT NULL DEFAULT 'units'")
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS total_limit NUMERIC(18,6)')
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS total_limit_basis VARCHAR(8) NOT NULL DEFAULT 'units'")
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS threshold_basis VARCHAR(8) NOT NULL DEFAULT 'units'")
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS threshold_quantity INTEGER NOT NULL DEFAULT 1')
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS buy_quantity INTEGER NOT NULL DEFAULT 1')
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS free_quantity INTEGER NOT NULL DEFAULT 1')
  if (process.env.DATABASE_URL) await pool.query(`UPDATE discount_campaigns dc SET reward_items=(
    SELECT COALESCE(jsonb_agg(jsonb_build_object('code', code, 'quantity', dc.free_quantity)), '[]'::jsonb)
    FROM unnest(dc.reward_product_codes) AS code
  ) WHERE dc.origin='ecommerce' AND dc.rule_type='buy_get' AND dc.reward_items='[]'::jsonb AND cardinality(dc.reward_product_codes)=1`)
  if (process.env.DATABASE_URL) await pool.query("UPDATE discount_campaigns SET active=FALSE WHERE origin='ecommerce' AND rule_type='buy_get' AND reward_items='[]'::jsonb AND active=TRUE")
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS allowed_customer_ids INTEGER[] NOT NULL DEFAULT '{}'")
  await pool.query("ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS allowed_cities TEXT[] NOT NULL DEFAULT '{}'")
  await pool.query('ALTER TABLE discount_campaigns ADD COLUMN IF NOT EXISTS exclude_network_customers BOOLEAN NOT NULL DEFAULT TRUE')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_discount_campaigns_origin_period ON discount_campaigns(origin,active,starts_on,ends_on)')
  if (process.env.DATABASE_URL) {
    await pool.query(`CREATE TABLE IF NOT EXISTS discount_campaign_usage (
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
    )`)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_discount_campaign_usage_campaign ON discount_campaign_usage(campaign_code,customer_external_id)')
    await pool.query('CREATE INDEX IF NOT EXISTS idx_discount_campaign_usage_order ON discount_campaign_usage(order_id)')
    await pool.query(`INSERT INTO discount_campaign_usage
      (order_item_id,order_id,campaign_code,customer_external_id,quantity_units,units_per_box,released_units)
      SELECT oi.id,o.id,oi.campaign_code,c.external_id,oi.units,oi.units_per_box,
             CASE WHEN o.status='cancelled' THEN oi.units ELSE 0 END
      FROM order_items oi JOIN orders o ON o.id=oi.order_id JOIN customers c ON c.id=o.customer_id
      WHERE oi.campaign_code IS NOT NULL AND (oi.is_gift=FALSE OR oi.table_unit_price IS NOT NULL)
        AND c.external_id IS NOT NULL
      ON CONFLICT (order_item_id,campaign_code) DO NOTHING`)
    await pool.query(`INSERT INTO discount_campaign_usage
      (order_item_id,order_id,campaign_code,customer_external_id,quantity_units,units_per_box,released_units)
      SELECT DISTINCT ON (buy.id,gift.campaign_code) buy.id,paid.id,gift.campaign_code,c.external_id,
        buy.units,buy.units_per_box,CASE WHEN paid.status='cancelled' OR bonus.status='cancelled' THEN buy.units ELSE 0 END
      FROM order_items gift
      JOIN orders bonus ON bonus.id=gift.order_id AND bonus.parent_order_id IS NOT NULL
      JOIN orders paid ON paid.id=bonus.parent_order_id
      JOIN order_items buy ON buy.order_id=paid.id AND buy.is_gift=FALSE
      JOIN discount_campaigns dc ON dc.external_id=gift.campaign_code AND dc.rule_type='buy_get'
      JOIN discount_campaign_products dcp ON dcp.campaign_id=dc.id AND dcp.product_id=buy.product_id
      JOIN customers c ON c.id=paid.customer_id
      WHERE gift.is_gift=TRUE AND c.external_id IS NOT NULL
      ON CONFLICT (order_item_id,campaign_code) DO NOTHING`)
  }
  if (process.env.DATABASE_URL) {
    await pool.query(`CREATE TABLE IF NOT EXISTS discount_campaign_customers (
      campaign_id BIGINT NOT NULL REFERENCES discount_campaigns(id) ON DELETE CASCADE,
      customer_external_id INTEGER NOT NULL CHECK (customer_external_id > 0),
      PRIMARY KEY (campaign_id, customer_external_id)
    )`)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_discount_campaign_customers_customer ON discount_campaign_customers(customer_external_id, campaign_id)')
  }
  if (process.env.DATABASE_URL) {
    await pool.query(`CREATE TABLE IF NOT EXISTS coupons (
    id BIGSERIAL PRIMARY KEY, code VARCHAR(40) NOT NULL UNIQUE, description TEXT NOT NULL,
    discount_type VARCHAR(10) NOT NULL CHECK (discount_type IN ('fixed','percent')),
    discount_value NUMERIC(14,2) NOT NULL CHECK (discount_value > 0),
    scope_type VARCHAR(12) NOT NULL CHECK (scope_type IN ('order','products','suppliers','sections')),
    active BOOLEAN NOT NULL DEFAULT TRUE, starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ,
    created_by_staff_user_id BIGINT REFERENCES staff_users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (discount_type <> 'percent' OR discount_value <= 100),
    CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
  )`)
    await pool.query(`CREATE TABLE IF NOT EXISTS coupon_targets (
    coupon_id BIGINT NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
    target_value INTEGER NOT NULL, PRIMARY KEY (coupon_id,target_value)
  )`)
    await pool.query(`CREATE TABLE IF NOT EXISTS order_coupons (
    order_id BIGINT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
    coupon_id BIGINT REFERENCES coupons(id) ON DELETE SET NULL,
    code VARCHAR(40) NOT NULL, description TEXT NOT NULL, discount_type VARCHAR(10) NOT NULL,
    discount_value NUMERIC(14,2) NOT NULL, eligible_subtotal NUMERIC(14,2) NOT NULL,
    discount_amount NUMERIC(14,2) NOT NULL
  )`)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_coupons_active_dates ON coupons(active,starts_at,ends_at)')
    await pool.query('ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_uses INTEGER')
    await pool.query('ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_uses_per_customer INTEGER DEFAULT 1')
    await pool.query('ALTER TABLE coupons ADD COLUMN IF NOT EXISTS first_order_only BOOLEAN NOT NULL DEFAULT FALSE')
    await pool.query('ALTER TABLE coupons ADD COLUMN IF NOT EXISTS exclude_network_customers BOOLEAN NOT NULL DEFAULT TRUE')
    await pool.query('ALTER TABLE coupons DROP CONSTRAINT IF EXISTS coupons_use_limits_check')
    await pool.query('ALTER TABLE coupons ADD CONSTRAINT coupons_use_limits_check CHECK ((max_uses IS NULL OR max_uses > 0) AND (max_uses_per_customer IS NULL OR max_uses_per_customer > 0))')
    await pool.query('CREATE INDEX IF NOT EXISTS idx_order_coupons_coupon_id ON order_coupons(coupon_id)')
  }
  if (process.env.DATABASE_URL) {
    await pool.query(`CREATE TABLE IF NOT EXISTS customer_favorites (
      customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (customer_id, product_id)
    )`)
    await pool.query('CREATE INDEX IF NOT EXISTS idx_customer_favorites_recent ON customer_favorites(customer_id, created_at DESC)')
  }
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(160)')
  await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_branch INTEGER')
  if (process.env.DATABASE_URL) {
    await pool.query('ALTER TABLE customer_commercial_conditions DROP CONSTRAINT IF EXISTS customer_commercial_conditions_stock_branch_check')
    await pool.query('ALTER TABLE customer_commercial_conditions ADD CONSTRAINT customer_commercial_conditions_stock_branch_check CHECK (stock_branch IN (1, 3))')
    await pool.query('ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_stock_branch_check')
    await pool.query('ALTER TABLE orders ADD CONSTRAINT orders_stock_branch_check CHECK (stock_branch IN (1, 3))')
  }
  if (process.env.DATABASE_URL) {
    // Preços da PCTABPR podem ter até 6 casas decimais.
    const unitPriceScale = await pool.query(
      `SELECT numeric_scale FROM information_schema.columns
       WHERE table_name='order_items' AND column_name='unit_price' AND table_schema=current_schema()`,
    )
    if (Number(unitPriceScale.rows[0]?.numeric_scale) !== 6) {
      await pool.query('ALTER TABLE order_items ALTER COLUMN unit_price TYPE NUMERIC(14,6)')
    }
  }
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_winthor_order_number ON orders(winthor_order_number)')
  // Tabelas criadas antes de 03/11 mantinham o padrão antigo 'received', que bloqueava o cancelamento.
  await pool.query("ALTER TABLE orders ALTER COLUMN status SET DEFAULT 'analysis'")
  await pool.query("UPDATE orders SET status='analysis' WHERE status='received'")
  await pool.query('UPDATE products SET retail_unit_price = unit_price WHERE retail_unit_price IS NULL')
  await pool.query('UPDATE products SET network_unit_price = unit_price WHERE network_unit_price IS NULL')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_products_department_section ON products(active, department_code, section_code)')
  await pool.query('CREATE INDEX IF NOT EXISTS idx_products_supplier ON products(active, supplier_id)')
  await pool.query('DELETE FROM sessions WHERE expires_at <= CURRENT_TIMESTAMP')
  await pool.query('DELETE FROM staff_sessions WHERE expires_at <= CURRENT_TIMESTAMP')
  await pool.query(`INSERT INTO institutional_page (
    id, hero_title, hero_subtitle, history_title, history_text, values_title, values_text
  ) VALUES (
    1,
    'Distribuindo mais do que produtos',
    'A Ômega Distribuidora aproxima grandes marcas dos negócios cearenses com confiança, agilidade e parceria.',
    'Nossa história',
    'Construímos nossa trajetória lado a lado com clientes, fornecedores e colaboradores. Nossa operação combina conhecimento do mercado, variedade de produtos e atendimento próximo para contribuir com o crescimento de cada parceiro.',
    'O que nos move',
    'Trabalhamos para entregar qualidade, eficiência e relações duradouras. Valorizamos a confiança, o compromisso com nossos clientes e a evolução contínua de nossos serviços.'
  ) ON CONFLICT (id) DO NOTHING`)
  if (process.env.SUPABASE_URL) {
    await pool.query('UPDATE customers SET password_hash=NULL WHERE password_hash IS NOT NULL')
    await pool.query('DELETE FROM sessions')
  }

  await ensureDefaultBanners()
  await ensureBootstrapAdmin()

  const countResult = await pool.query('SELECT COUNT(*)::int AS count FROM products')
  if (Number(countResult.rows[0].count) === 0) await seedDatabase()
  await ensureBundledProductImages()
  if (!process.env.DATABASE_URL) await ensureLocalCustomer()
}

async function ensureBundledProductImages() {
  let fileNames = []
  try {
    fileNames = await readdir(bundledProductImagesUrl)
  } catch {
    console.warn('[images] diretório de imagens iniciais não encontrado.')
    return
  }
  const imageByCode = new Map()
  for (const fileName of fileNames) {
    const match = /^(\d+)\.webp$/i.exec(fileName)
    if (match) imageByCode.set(Number(match[1]), `/assets/products/${fileName}?v=webp-v1`)
  }

  const migrationKey = 'product_images_webp_v1_imported'
  const migration = await pool.query('SELECT value FROM app_settings WHERE key=$1 LIMIT 1', [migrationKey])
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (!migration.rows.length) {
      // Substitui integralmente o acervo antigo, sem afetar futuros uploads feitos pela gestão.
      await client.query(`UPDATE products SET image_path=NULL, image_data=NULL, image_mime=NULL,
        image_hidden=FALSE, image_updated_at=NULL`)
    }
    for (const [code, imagePath] of imageByCode) {
      await client.query(
        `UPDATE products SET image_path=$1
         WHERE external_id=$2 AND image_data IS NULL AND image_hidden=FALSE
           AND COALESCE(image_path,'') <> $1`,
        [imagePath, code],
      )
    }
    await client.query(
      `INSERT INTO app_settings (key,value) VALUES ($1,$2)
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=CURRENT_TIMESTAMP`,
      [migrationKey, String(imageByCode.size)],
    )
    await client.query('COMMIT')
    console.info(`[images] ${imageByCode.size} imagens WEBP iniciais disponíveis.`)
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function ensureCatalogCategories() {
  const migration = await pool.query("SELECT value FROM app_settings WHERE key='catalog_categories_v1_migrated' LIMIT 1")
  if (migration.rows.length) return
  const defaults = ['Limpeza', 'Higiene', 'Utilidades', 'Alimentos']
  for (let index = 0; index < defaults.length; index += 1) {
    await pool.query(
      `INSERT INTO catalog_categories (name, position)
       VALUES ($1,$2) ON CONFLICT (name) DO NOTHING`,
      [defaults[index], index + 1],
    )
  }
  const legacyMappings = await pool.query(
    `SELECT p.id AS product_id, c.id AS category_id
     FROM products p JOIN catalog_categories c ON LOWER(c.name) = LOWER(p.category)
     WHERE p.category IS NOT NULL AND p.category <> ''`,
  )
  for (const mapping of legacyMappings.rows) {
    await pool.query(
      `INSERT INTO product_categories (product_id, category_id)
       VALUES ($1,$2) ON CONFLICT (product_id, category_id) DO NOTHING`,
      [mapping.product_id, mapping.category_id],
    )
  }
  await pool.query(
    `INSERT INTO app_settings (key,value) VALUES ('catalog_categories_v1_migrated','true')
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=CURRENT_TIMESTAMP`,
  )
}

async function ensureDefaultBanners() {
  const result = await pool.query('SELECT COUNT(*)::int AS count FROM banners')
  if (Number(result.rows[0].count) > 0) return
  await pool.query(
    `INSERT INTO banners (title, alt_text, image_path, target_url, position) VALUES
      ('Institucional Ômega', 'Tudo que o seu negócio precisa, em um só lugar', '/assets/banner-omega.png', '#produtos', 1),
      ('Linha Bombril', 'Linha Bombril: mais limpeza para o seu dia a dia', '/assets/banner-bombril.png', '#produtos', 2)`,
  )
}

async function ensureBootstrapAdmin() {
  // A senha padrão só existe no banco temporário de desenvolvimento, nunca em produção.
  const password = process.env.ADMIN_PASSWORD || (!process.env.DATABASE_URL && !isProductionRuntime ? 'Admin@2026' : '')
  if (!password) {
    console.warn('[auth] ADMIN_PASSWORD ausente: a conta administrativa inicial não foi criada.')
    return
  }
  const email = String(process.env.ADMIN_EMAIL || 'admin@omegadistribuidora.com.br').trim().toLowerCase()
  const name = String(process.env.ADMIN_NAME || 'Administrador Ômega').trim()
  const existing = await pool.query('SELECT id FROM staff_users WHERE LOWER(email) = $1 LIMIT 1', [email])
  if (existing.rows.length) {
    // Redefinição explícita: ADMIN_PASSWORD_RESET=true grava ADMIN_PASSWORD na conta e encerra as sessões dela.
    // Remova a variável depois do primeiro acesso para que reinícios não sobrescrevam a senha.
    if (String(process.env.ADMIN_PASSWORD_RESET || '').trim().toLowerCase() === 'true') {
      await pool.query(
        `UPDATE staff_users SET password_hash=$2, active=TRUE, role='ADMIN', updated_at=CURRENT_TIMESTAMP WHERE id=$1`,
        [existing.rows[0].id, hashPassword(password)],
      )
      await pool.query('DELETE FROM staff_sessions WHERE staff_user_id=$1', [existing.rows[0].id])
      console.warn(`[auth] senha da conta administrativa ${email} redefinida por ADMIN_PASSWORD_RESET. Remova essa variável.`)
    }
    return
  }
  await pool.query(
    `INSERT INTO staff_users (name, email, password_hash, role)
     VALUES ($1,$2,$3,'ADMIN')`,
    [name, email, hashPassword(password)],
  )
  console.info(`[auth] conta administrativa inicial criada para ${email}.`)
}

async function seedDatabase() {
  const seed = JSON.parse(await readFile(seedUrl, 'utf8'))
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const productIds = new Map()
    for (const product of seed.products) {
      const result = await client.query(
        `INSERT INTO products (
          company, external_id, supplier_id, brand, name, package, master_package,
          units_per_box, sales_multiple, min_boxes, unit_price, list_unit_price, retail_unit_price,
          network_unit_price, department, section, source_category, category, ean,
          stock_units, image_path, active, price_date
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23
        ) RETURNING id`,
        [
          seed.source, product.externalId, product.supplierId, product.brand, product.name,
          product.package, product.masterPackage, product.unitsPerBox, product.salesMultiple ?? product.unitsPerBox ?? 1, product.minBoxes,
          product.unitPrice, product.listUnitPrice,
          product.retailUnitPrice ?? product.unitPrice,
          product.networkUnitPrice ?? product.unitPrice,
          product.department, product.section, product.sourceCategory, product.category,
          product.ean, product.stockUnits, product.image, product.active, product.priceDate,
        ],
      )
      productIds.set(product.externalId, result.rows[0].id)
    }

    for (const sale of seed.sales) {
      const productId = productIds.get(sale.externalProductId)
      if (productId) {
        await client.query(
          'INSERT INTO sales (product_id, sold_at, quantity, revenue) VALUES ($1,$2,$3,$4)',
          [productId, sale.soldAt, sale.quantity, sale.revenue],
        )
      }
    }

    await client.query('COMMIT')
    console.info(`[db] Seed carregado: ${seed.products.length} produtos reais da ${seed.source}.`)
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function ensureLocalCustomer() {
  const passwordHash = hashPassword('Omega@2026')
  await pool.query(
    `INSERT INTO customers (
       external_id, document, person_type, legal_name, trade_name, phone, email,
       password_hash, sales_channel, postal_code, address_line, neighborhood, city, state, source
     ) VALUES ($1,$2,'CNPJ',$3,$4,$5,$6,$7,'Varejo',$8,$9,$10,$11,$12,'erp-snapshot')
     ON CONFLICT (document) DO UPDATE SET
       email = CASE WHEN customers.email = '' THEN EXCLUDED.email ELSE customers.email END,
       password_hash = COALESCE(customers.password_hash, EXCLUDED.password_hash),
       sales_channel = COALESCE(customers.sales_channel, EXCLUDED.sales_channel)`,
    [
      22132, '41600131000197', 'Omega Dist. De Prod. Alimenticios Eireli', 'Omega Matriz',
      '8592020207', 'ecommerce@omegadistribuidora.com.br', passwordHash, '60015141',
      'Rua Teresa Cristina, 1258', 'Centro', 'Fortaleza', 'CE',
    ],
  )
}
