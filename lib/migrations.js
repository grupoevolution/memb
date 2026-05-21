/**
 * Auto-migrations — rodam no boot do servidor.
 *
 * Cada migration usa IF NOT EXISTS, então é segura de rodar várias vezes.
 * Quando você adiciona uma coluna/tabela nova, soma aqui — não precisa
 * mais entrar no console pra rodar init-db.js.
 */

const db = require('../db');
const { logger } = require('./logger');

const MIGRATIONS = [
    // Colunas novas em hero_slides (A/B test)
    `ALTER TABLE hero_slides ADD COLUMN IF NOT EXISTS variant_group VARCHAR(40)`,
    `ALTER TABLE hero_slides ADD COLUMN IF NOT EXISTS variant_weight INTEGER DEFAULT 100`,

    // Badge customizável por produto (texto + cor)
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS badge_text VARCHAR(40)`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS badge_color VARCHAR(20)`,

    // Dados ricos da tela de detalhe do produto (galeria extra, stats, urgência, CTA, reviews)
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS extra_data JSONB DEFAULT '{}'::jsonb`,

    // Flag de publicação — produto só aparece pro cliente quando is_published = true.
    // Default FALSE pra que produtos novos sem gateway/link fiquem em rascunho.
    // Produtos antigos (que já têm gateway) são marcados true logo abaixo.
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT false`,
    // Marca como publicado qualquer produto que JÁ tinha oferta vinculada
    // (estavam no ar antes dessa migration). Idempotente: só atualiza onde
    // ainda está false. Roda só uma vez efetivamente.
    `UPDATE products p
        SET is_published = true
        WHERE is_published = false
          AND EXISTS (SELECT 1 FROM product_offers po WHERE po.product_id = p.id)`,
    `CREATE INDEX IF NOT EXISTS idx_products_published ON products(is_published) WHERE is_published = true`,

    // tracking_events (eventos de comportamento do cliente)
    `CREATE TABLE IF NOT EXISTS tracking_events (
        id              BIGSERIAL PRIMARY KEY,
        event_type      VARCHAR(60) NOT NULL,
        customer_email  VARCHAR(255),
        product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
        metadata        JSONB DEFAULT '{}'::jsonb,
        created_at      TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tracking_type ON tracking_events(event_type)`,
    `CREATE INDEX IF NOT EXISTS idx_tracking_product ON tracking_events(product_id)`,
    `CREATE INDEX IF NOT EXISTS idx_tracking_email ON tracking_events(LOWER(customer_email))`,
    `CREATE INDEX IF NOT EXISTS idx_tracking_date ON tracking_events(created_at DESC)`,

    // push_subscriptions (Web Push API)
    `CREATE TABLE IF NOT EXISTS push_subscriptions (
        id              SERIAL PRIMARY KEY,
        customer_email  VARCHAR(255),
        endpoint        TEXT UNIQUE NOT NULL,
        p256dh          TEXT NOT NULL,
        auth            TEXT NOT NULL,
        user_agent      TEXT,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        last_used_at    TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_push_email ON push_subscriptions(LOWER(customer_email))`,

    // referrals (indicação viral via Telegram)
    `CREATE TABLE IF NOT EXISTS referrals (
        id              BIGSERIAL PRIMARY KEY,
        referrer_email  VARCHAR(255) NOT NULL,
        referrer_code   VARCHAR(40) NOT NULL,
        referred_email  VARCHAR(255),
        referred_telegram_id VARCHAR(60),
        product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
        status          VARCHAR(20) DEFAULT 'pending',
        reward_desejos  INTEGER DEFAULT 0,
        reward_xp       INTEGER DEFAULT 0,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        converted_at    TIMESTAMPTZ,
        rewarded_at     TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(LOWER(referrer_email))`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_code ON referrals(referrer_code)`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_status ON referrals(status)`,

    // Produto em múltiplas esteiras — remove o UNIQUE(product_id) que prendia
    // 1 produto a 1 esteira só. Troca por UNIQUE(carousel_id, product_id):
    // mesmo produto pode estar em N esteiras, mas não duplica na MESMA esteira.
    // Idempotente: dropa (se existir) e recria sempre.
    `ALTER TABLE carousel_products DROP CONSTRAINT IF EXISTS carousel_products_product_id_key`,
    `ALTER TABLE carousel_products DROP CONSTRAINT IF EXISTS carousel_products_carousel_id_product_id_key`,
    `ALTER TABLE carousel_products ADD CONSTRAINT carousel_products_carousel_id_product_id_key UNIQUE (carousel_id, product_id)`,

    // Hero pode ser banner 100% visual — sem título e sem produto vinculado.
    // Remove os NOT NULL de product_id e title. DROP NOT NULL é idempotente.
    `ALTER TABLE hero_slides ALTER COLUMN product_id DROP NOT NULL`,
    `ALTER TABLE hero_slides ALTER COLUMN title DROP NOT NULL`,
    // Troca ON DELETE CASCADE por SET NULL: se o produto vinculado for deletado,
    // o hero vira banner visual em vez de sumir junto.
    `ALTER TABLE hero_slides DROP CONSTRAINT IF EXISTS hero_slides_product_id_fkey`,
    `ALTER TABLE hero_slides ADD CONSTRAINT hero_slides_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL`,

    // Remove as 3 esteiras de exemplo que vinham como seed do schema.
    // Só apaga se ainda estiverem VAZIAS (não destrói esteira que o admin populou).
    `DELETE FROM home_carousels
        WHERE title IN ('🔥 Em alta agora', 'Mais quentes hoje', 'Volte pra onde parou')
          AND NOT EXISTS (SELECT 1 FROM carousel_products cp WHERE cp.carousel_id = home_carousels.id)`,

    // ─────────────────────────────────────────────────────────────
    // Áudio em produtos — 1 áudio por produto, com toggle
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS audio_url TEXT`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS audio_enabled BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS audio_title VARCHAR(120)`,

    // ─────────────────────────────────────────────────────────────
    // Chamadas de vídeo simuladas
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS video_calls (
        id                  SERIAL PRIMARY KEY,
        name                VARCHAR(120) NOT NULL,
        slug                VARCHAR(80) UNIQUE NOT NULL,
        category            VARCHAR(20) NOT NULL DEFAULT 'amostra',
        model_name          VARCHAR(120) NOT NULL,
        model_photo         TEXT,
        video_url           TEXT,
        redirect_link       TEXT,
        cta_text            VARCHAR(60),
        trigger_type        VARCHAR(20) NOT NULL DEFAULT 'on_login',
        trigger_delay_sec   INTEGER NOT NULL DEFAULT 5,
        active              BOOLEAN NOT NULL DEFAULT true,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_video_calls_active ON video_calls(active) WHERE active = true`,
    `CREATE INDEX IF NOT EXISTS idx_video_calls_trigger ON video_calls(trigger_type)`,

    // ─────────────────────────────────────────────────────────────
    // Chamada vinculada ao produto (produto-chamada)
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE products ADD COLUMN IF NOT EXISTS video_call_id INTEGER REFERENCES video_calls(id) ON DELETE SET NULL`,
    `CREATE INDEX IF NOT EXISTS idx_products_video_call ON products(video_call_id) WHERE video_call_id IS NOT NULL`,

    // ─────────────────────────────────────────────────────────────
    // FUNÍS — landing customizada por link de campanha
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS funnels (
        id                  SERIAL PRIMARY KEY,
        slug                VARCHAR(80) UNIQUE NOT NULL,
        name                VARCHAR(120) NOT NULL,
        description         TEXT,
        featured_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
        video_call_id       INTEGER REFERENCES video_calls(id) ON DELETE SET NULL,
        active              BOOLEAN NOT NULL DEFAULT true,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_funnels_active ON funnels(active) WHERE active = true`,

    `CREATE TABLE IF NOT EXISTS funnel_visits (
        id              BIGSERIAL PRIMARY KEY,
        funnel_id       INTEGER NOT NULL REFERENCES funnels(id) ON DELETE CASCADE,
        funnel_slug     VARCHAR(80) NOT NULL,
        customer_email  VARCHAR(255),
        ip              VARCHAR(45),
        user_agent      TEXT,
        converted       BOOLEAN NOT NULL DEFAULT false,
        visited_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        converted_at    TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_visits_slug ON funnel_visits(funnel_slug)`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_visits_email ON funnel_visits(LOWER(customer_email))`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_visits_date ON funnel_visits(visited_at DESC)`,

    // ─────────────────────────────────────────────────────────────
    // Chamada: CTA configur\u00e1vel no final (interno ao sistema)
    // ─────────────────────────────────────────────────────────────
    `ALTER TABLE video_calls ADD COLUMN IF NOT EXISTS cta_type VARCHAR(20) NOT NULL DEFAULT 'home'`,
    // cta_type: 'home' | 'calls_catalog' | 'product' | 'category' | 'external'
    `ALTER TABLE video_calls ADD COLUMN IF NOT EXISTS cta_target_id INTEGER`,
    // cta_target_id: id do produto ou categoria (depende de cta_type)

    // ─────────────────────────────────────────────────────────────
    // Hist\u00f3rico: chamadas vistas por cliente (n\u00e3o repete chamada)
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS customer_call_history (
        id              BIGSERIAL PRIMARY KEY,
        customer_email  VARCHAR(255) NOT NULL,
        video_call_id   INTEGER NOT NULL REFERENCES video_calls(id) ON DELETE CASCADE,
        funnel_slug     VARCHAR(80),
        seen_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(customer_email, video_call_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_call_history_email ON customer_call_history(LOWER(customer_email))`,

    // ─────────────────────────────────────────────────────────────
    // Etapas do fun\u00edl (sequ\u00eancia de eventos p\u00f3s-login)
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS funnel_steps (
        id              SERIAL PRIMARY KEY,
        funnel_id       INTEGER NOT NULL REFERENCES funnels(id) ON DELETE CASCADE,
        step_order      INTEGER NOT NULL DEFAULT 0,
        type            VARCHAR(30) NOT NULL,
        -- type: 'video_call' | 'notification' | 'open_product'
        delay_seconds   INTEGER NOT NULL DEFAULT 0,
        video_call_id   INTEGER REFERENCES video_calls(id) ON DELETE SET NULL,
        product_id      INTEGER REFERENCES products(id) ON DELETE SET NULL,
        title           VARCHAR(120),
        message         TEXT,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_funnel_steps_funnel ON funnel_steps(funnel_id, step_order)`,

    // ─────────────────────────────────────────────────────────────
    // M\u00faltiplos planos por produto (Basic, VIP, Premium, etc.)
    // ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS product_plans (
        id              SERIAL PRIMARY KEY,
        product_id      INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        name            VARCHAR(80) NOT NULL,
        price           DECIMAL(10,2) NOT NULL DEFAULT 0,
        original_price  DECIMAL(10,2),
        badge           VARCHAR(40),
        benefits        TEXT,
        checkout_url    TEXT,
        is_recommended  BOOLEAN NOT NULL DEFAULT false,
        display_order   INTEGER NOT NULL DEFAULT 0,
        active          BOOLEAN NOT NULL DEFAULT true,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_product_plans_product ON product_plans(product_id, display_order)`,
];

// Aplica schema.sql inteiro se o banco estiver vazio (primeiro deploy).
// Detecta vazio checando se a tabela `products` existe.
async function ensureBaseSchema() {
    try {
        const { rows } = await db.query(`
            SELECT EXISTS (
                SELECT 1 FROM information_schema.tables
                WHERE table_schema = 'public' AND table_name = 'products'
            ) AS exists
        `);
        if (rows[0]?.exists) {
            logger.info('[schema] tabelas base já existem — pulando schema.sql');
            return;
        }
        logger.info('[schema] banco vazio detectado — aplicando schema.sql completo...');
        const fs = require('fs');
        const path = require('path');
        const schemaPath = path.join(__dirname, '..', 'db', 'schema.sql');
        const schema = fs.readFileSync(schemaPath, 'utf8');
        await db.query(schema);
        logger.info('[schema] schema.sql aplicado com sucesso.');

        // Cria admin inicial
        const bcrypt = require('bcryptjs');
        const username = process.env.ADMIN_USERNAME || 'admin';
        const password = process.env.ADMIN_INITIAL_PASSWORD || 'admin12345';
        const { rows: existing } = await db.query('SELECT id FROM admins WHERE username = $1', [username]);
        if (existing.length === 0) {
            const hash = await bcrypt.hash(password, 12);
            await db.query('INSERT INTO admins (username, password_hash) VALUES ($1, $2)', [username, hash]);
            logger.info(`[schema] admin "${username}" criado. Senha: ${password === 'admin12345' ? 'admin12345 (TROQUE!)' : '(definida via env)'}`);
        }
    } catch (err) {
        logger.error('[schema] falha ao aplicar schema base:', err.message);
        throw err;
    }
}

async function runMigrations() {
    // Primeiro garante que o schema base existe
    try {
        await ensureBaseSchema();
    } catch (err) {
        logger.error('[migrations] schema base falhou — abortando migrations incrementais');
        return;
    }

    let applied = 0;
    let failed = 0;
    for (const sql of MIGRATIONS) {
        try {
            await db.query(sql);
            applied++;
        } catch (err) {
            failed++;
            logger.warn(`[migration] falhou: ${err.message} | SQL: ${sql.slice(0, 80)}...`);
        }
    }
    logger.info(`[migrations] ${applied}/${MIGRATIONS.length} aplicadas (${failed} falharam)`);
}

module.exports = { runMigrations };
