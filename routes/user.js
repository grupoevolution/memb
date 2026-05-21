/**
 * =============================================================================
 * routes/user.js — API do app do cliente
 * =============================================================================
 *
 * Rotas:
 *   POST   /api/user/login          Login email-only (com mailcheck)
 *   POST   /api/user/logout         Limpa sessão
 *   GET    /api/user/me             Dados do cliente logado + contagens
 *   GET    /api/user/catalog        Catálogo completo (funciona sem login)
 *   GET    /api/user/library        Produtos que o cliente tem acesso (exige login)
 *
 *   POST   /api/user/products       [LEGADO] Mantido pra não quebrar backend atual
 *
 * =============================================================================
 */

const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const db = require('../db');
const { logger } = require('../lib/logger');
const { 
    loginClient, 
    requireUser, 
    optionalUser,
    USER_COOKIE_NAME,
    USER_COOKIE_OPTIONS,
} = require('../lib/user-auth');


// ----------------------------------------------------------------------------
// AUTH: Login, logout, me
// ----------------------------------------------------------------------------

/**
 * POST /api/user/login
 * Body: { email: string, skipSuggestion?: boolean }
 *
 * Se email tem typo comum (gmial → gmail), retorna:
 *   { success: false, needsConfirmation: true, suggestion: "user@gmail.com" }
 *
 * Cliente pode forçar login sem correção mandando { email, skipSuggestion: true }.
 *
 * Se sucesso: seta cookie httpOnly e retorna:
 *   { success: true, email, productsCount }
 */
router.post('/login', async (req, res) => {
    const { email, skipSuggestion } = req.body || {};
    
    // Se cliente pediu pra pular sugestão, força login direto
    if (skipSuggestion) {
        const forced = await forceLoginWithoutSuggestion(email);
        if (forced.success) {
            res.cookie(USER_COOKIE_NAME, forced.token, USER_COOKIE_OPTIONS);
            return res.json({ 
                success: true, 
                email: forced.email,
                productsCount: forced.productsCount,
            });
        }
        return res.status(400).json(forced);
    }
    
    const result = await loginClient(email);
    
    // Se tem sugestão, retorna pro frontend decidir
    if (result.needsConfirmation) {
        return res.json(result);
    }
    
    // Se falhou, retorna erro
    if (!result.success) {
        return res.status(400).json(result);
    }
    
    // Sucesso: seta cookie
    res.cookie(USER_COOKIE_NAME, result.token, USER_COOKIE_OPTIONS);
    
    return res.json({ 
        success: true, 
        email: result.email,
        productsCount: result.productsCount,
    });
});


/**
 * Helper pra forçar login sem checagem de mailcheck.
 * (Cliente disse "não, meu email é esse mesmo").
 */
async function forceLoginWithoutSuggestion(email) {
    const normalizedEmail = (email || '').toLowerCase().trim();
    
    // Regex básica
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
        return { success: false, error: 'Email inválido' };
    }
    
    if (normalizedEmail.length > 254) {
        return { success: false, error: 'Email muito longo' };
    }
    
    try {
        // Upsert customer
        await db.query(`
            INSERT INTO customers (email, first_seen_at, last_login_at)
            VALUES ($1, NOW(), NOW())
            ON CONFLICT (email) DO UPDATE SET last_login_at = NOW()
        `, [normalizedEmail]);
        
        const { rows: [{ count }] } = await db.query(`
            SELECT COUNT(*)::int as count
            FROM user_access 
            WHERE LOWER(email) = $1 AND status = 'active'
        `, [normalizedEmail]);
        
        const token = jwt.sign(
            { email: normalizedEmail, type: 'user' },
            process.env.JWT_SECRET + ':user',
            { expiresIn: '90d' }
        );
        
        logger.info(`Cliente '${normalizedEmail}' logou (skipSuggestion)`);
        
        return {
            success: true,
            token,
            email: normalizedEmail,
            productsCount: count,
        };
    } catch (err) {
        logger.error('Erro em forceLoginWithoutSuggestion:', err);
        return { success: false, error: 'Erro interno' };
    }
}


/**
 * POST /api/user/logout
 * Limpa o cookie de sessão.
 */
router.post('/logout', (req, res) => {
    res.clearCookie(USER_COOKIE_NAME, USER_COOKIE_OPTIONS);
    return res.json({ success: true });
});


/**
 * GET /api/user/me
 * Retorna dados do cliente logado.
 * Se não estiver logado, retorna 401.
 */
router.get('/me', requireUser, async (req, res) => {
    const email = req.user.email;
    const isAnon = !!req.user.anonymous;

    // Sessão anônima (preview de funíl): retorna user fake sem ler banco
    if (isAnon) {
        return res.json({
            success: true,
            user: {
                email: email,
                name: 'Visitante',
                anonymous: true,
                funnel: req.user.funnel || null,
                firstSeenAt: null,
                lastLoginAt: null,
                totalPurchases: 0,
                totalSpent: 0,
                activeAccessCount: 0,
            },
        });
    }

    try {
        const { rows: [data] } = await db.query(`
            SELECT
                c.email,
                c.name,
                c.first_seen_at,
                c.last_login_at,
                c.total_purchases,
                c.total_spent,
                (
                    SELECT COUNT(*)::int
                    FROM user_access ua
                    WHERE LOWER(ua.email) = LOWER(c.email) AND ua.status = 'active'
                ) as active_access_count
            FROM customers c
            WHERE LOWER(c.email) = $1
        `, [email]);

        if (!data) {
            return res.status(401).json({
                success: false,
                error: 'Conta não encontrada',
                needsLogin: true,
            });
        }

        return res.json({
            success: true,
            user: {
                email: data.email,
                name: data.name,
                firstSeenAt: data.first_seen_at,
                lastLoginAt: data.last_login_at,
                totalPurchases: data.total_purchases,
                totalSpent: parseFloat(data.total_spent || 0),
                activeAccessCount: data.active_access_count,
            },
        });
    } catch (err) {
        logger.error('Erro em /me:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// ----------------------------------------------------------------------------
// CATÁLOGO: produtos disponíveis (funciona sem login)
// ----------------------------------------------------------------------------

/**
 * GET /api/user/catalog
 * Retorna todos os produtos ATIVOS.
 * Se logado, marca quais o cliente já tem acesso.
 */
router.get('/catalog', optionalUser, async (req, res) => {
    try {
        const { rows: [gatewaySetting] } = await db.query(
            `SELECT value FROM system_settings WHERE key = 'active_gateway'`
        );
        const activeGateway = gatewaySetting?.value?.replace(/"/g, '') || 'kirvano';
        
        const { rows: catalog } = await db.query(`
            SELECT
                p.id,
                p.name,
                p.description,
                p.banner_url,
                p.main_video_url,
                p.price,
                p.is_featured,
                p.display_order,
                p.created_at,
                COALESCE(p.badge_text, NULL) as badge_text,
                COALESCE(p.badge_color, NULL) as badge_color,
                COALESCE(p.extra_data, '{}'::jsonb) as extra_data,
                p.audio_url,
                COALESCE(p.audio_enabled, false) as audio_enabled,
                p.audio_title,
                p.video_call_id,
                (
                    SELECT json_build_object(
                        'id', vc.id, 'slug', vc.slug, 'category', vc.category,
                        'model_name', vc.model_name, 'model_photo', vc.model_photo,
                        'video_url', vc.video_url, 'redirect_link', vc.redirect_link,
                        'cta_text', vc.cta_text, 'trigger_delay_sec', vc.trigger_delay_sec,
                        'cta_type', COALESCE(vc.cta_type, 'home'),
                        'cta_target_id', vc.cta_target_id
                    )
                    FROM video_calls vc WHERE vc.id = p.video_call_id AND vc.active = true
                ) as video_call,
                (
                    SELECT json_agg(
                        json_build_object(
                            'id', pp.id, 'name', pp.name, 'price', pp.price,
                            'original_price', pp.original_price, 'badge', pp.badge,
                            'benefits', pp.benefits, 'checkout_url', pp.checkout_url,
                            'is_recommended', pp.is_recommended,
                            'display_order', pp.display_order
                        ) ORDER BY pp.display_order, pp.id
                    )
                    FROM product_plans pp WHERE pp.product_id = p.id AND pp.active = true
                ) as plans,
                c.name as category_name,
                c.slug as category_slug,
                c.id as category_id,
                (
                    SELECT json_build_object(
                        'gateway', po.gateway,
                        'offer_id', po.offer_id,
                        'checkout_url', po.checkout_url,
                        'price', po.price
                    )
                    FROM product_offers po 
                    WHERE po.product_id = p.id 
                      AND po.gateway = $1 
                      AND po.is_active = true
                    ORDER BY po.priority DESC
                    LIMIT 1
                ) as checkout,
                (
                    SELECT json_agg(
                        json_build_object(
                            'type', pm.media_type,
                            'url', pm.url,
                            'thumbnail_url', pm.thumbnail_url
                        ) ORDER BY pm.display_order
                    )
                    FROM product_media pm 
                    WHERE pm.product_id = p.id
                ) as gallery
            FROM products p
            LEFT JOIN categories c ON c.id = p.category_id
            WHERE p.is_active = true
              AND p.is_published = true
            ORDER BY p.is_featured DESC, p.display_order, p.created_at DESC
        `, [activeGateway]);
        
        // Se logado, marca quais produtos o cliente já tem
        let ownedIds = new Set();
        if (req.user?.email) {
            const { rows: owned } = await db.query(`
                SELECT DISTINCT product_id 
                FROM user_access 
                WHERE LOWER(email) = $1 AND status = 'active'
            `, [req.user.email]);
            ownedIds = new Set(owned.map(r => r.product_id));
        }
        
        const catalogWithOwnership = catalog.map(p => ({
            ...p,
            price: parseFloat(p.price || 0),
            hasAccess: ownedIds.has(p.id),
        }));
        
        return res.json({
            success: true,
            loggedIn: !!req.user,
            activeGateway,
            catalog: catalogWithOwnership,
        });
    } catch (err) {
        logger.error('Erro em /catalog:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


/**
 * GET /api/user/library
 * Produtos que o cliente TEM acesso ativo.
 * Exige login.
 */
router.get('/library', requireUser, async (req, res) => {
    const email = req.user.email;
    
    try {
        const { rows: library } = await db.query(`
            SELECT
                p.id,
                p.name,
                p.description,
                p.banner_url,
                p.main_video_url,
                p.access_url,
                p.price,
                p.audio_url,
                COALESCE(p.audio_enabled, false) as audio_enabled,
                p.audio_title,
                p.video_call_id,
                (
                    SELECT json_build_object(
                        'id', vc.id, 'slug', vc.slug, 'category', vc.category,
                        'model_name', vc.model_name, 'model_photo', vc.model_photo,
                        'video_url', vc.video_url, 'redirect_link', vc.redirect_link,
                        'cta_text', vc.cta_text, 'trigger_delay_sec', vc.trigger_delay_sec,
                        'cta_type', COALESCE(vc.cta_type, 'home'),
                        'cta_target_id', vc.cta_target_id
                    )
                    FROM video_calls vc WHERE vc.id = p.video_call_id AND vc.active = true
                ) as video_call,
                (
                    SELECT json_agg(
                        json_build_object(
                            'id', pp.id, 'name', pp.name, 'price', pp.price,
                            'original_price', pp.original_price, 'badge', pp.badge,
                            'benefits', pp.benefits, 'checkout_url', pp.checkout_url,
                            'is_recommended', pp.is_recommended,
                            'display_order', pp.display_order
                        ) ORDER BY pp.display_order, pp.id
                    )
                    FROM product_plans pp WHERE pp.product_id = p.id AND pp.active = true
                ) as plans,
                c.name as category_name,
                c.slug as category_slug,
                ua.granted_at,
                ua.gateway as purchase_gateway,
                ua.sale_amount,
                (
                    SELECT json_agg(
                        json_build_object(
                            'type', pm.media_type,
                            'url', pm.url,
                            'thumbnail_url', pm.thumbnail_url
                        ) ORDER BY pm.display_order
                    )
                    FROM product_media pm 
                    WHERE pm.product_id = p.id
                ) as gallery
            FROM user_access ua
            INNER JOIN products p ON p.id = ua.product_id
            LEFT JOIN categories c ON c.id = p.category_id
            WHERE LOWER(ua.email) = $1
              AND ua.status = 'active'
              AND p.is_active = true
            ORDER BY ua.granted_at DESC
        `, [email]);
        
        return res.json({
            success: true,
            email,
            library: library.map(p => ({
                ...p,
                price: parseFloat(p.price || 0),
                saleAmount: parseFloat(p.sale_amount || 0),
            })),
        });
    } catch (err) {
        logger.error('Erro em /library:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// ----------------------------------------------------------------------------
// LEGADO — mantém compatível com versão anterior do backend
// ----------------------------------------------------------------------------

/**
 * POST /api/user/products [LEGADO]
 * Mantido pra não quebrar código que chamava essa rota.
 * Novo código deve usar /catalog e /library.
 */
router.post('/products', async (req, res) => {
    const { email } = req.body || {};
    
    if (!email) {
        return res.status(400).json({ success: false, error: 'Email obrigatório' });
    }
    
    const normalizedEmail = email.toLowerCase().trim();
    
    try {
        await db.query(`
            UPDATE customers SET last_login_at = NOW()
            WHERE LOWER(email) = $1
        `, [normalizedEmail]);
        
        const { rows: userProducts } = await db.query(`
            SELECT p.*, 
                   c.name as category_name,
                   c.slug as category_slug,
                   ua.granted_at as access_granted_at,
                   ua.gateway as access_gateway,
                   true as has_access,
                   (
                       SELECT json_agg(
                           json_build_object(
                               'type', pm.media_type,
                               'url', pm.url,
                               'thumbnail_url', pm.thumbnail_url
                           ) ORDER BY pm.display_order
                       )
                       FROM product_media pm WHERE pm.product_id = p.id
                   ) as gallery
            FROM user_access ua
            INNER JOIN products p ON p.id = ua.product_id
            LEFT JOIN categories c ON c.id = p.category_id
            WHERE LOWER(ua.email) = $1 
              AND ua.status = 'active'
              AND p.is_active = true
            ORDER BY ua.granted_at DESC
        `, [normalizedEmail]);
        
        const { rows: [gatewaySetting] } = await db.query(
            `SELECT value FROM system_settings WHERE key = 'active_gateway'`
        );
        const activeGateway = gatewaySetting?.value?.replace(/"/g, '') || 'kirvano';
        
        const userProductIds = userProducts.map(p => p.id);
        const userProductIdsArr = userProductIds.length > 0 ? userProductIds : [-1];
        
        const { rows: catalog } = await db.query(`
            SELECT p.*,
                   c.name as category_name,
                   c.slug as category_slug,
                   (
                       SELECT json_build_object(
                           'gateway', po.gateway,
                           'offer_id', po.offer_id,
                           'checkout_url', po.checkout_url,
                           'price', po.price
                       )
                       FROM product_offers po 
                       WHERE po.product_id = p.id AND po.gateway = $1 AND po.is_active = true
                       LIMIT 1
                   ) as checkout,
                   (
                       SELECT json_agg(
                           json_build_object(
                               'type', pm.media_type,
                               'url', pm.url,
                               'thumbnail_url', pm.thumbnail_url
                           ) ORDER BY pm.display_order
                       )
                       FROM product_media pm WHERE pm.product_id = p.id
                   ) as gallery,
                   false as has_access
            FROM products p
            LEFT JOIN categories c ON c.id = p.category_id
            WHERE p.is_active = true
              AND p.is_published = true
              AND p.id != ALL($2::int[])
            ORDER BY p.is_featured DESC, p.display_order, p.created_at DESC
        `, [activeGateway, userProductIdsArr]);
        
        return res.json({
            success: true,
            email: normalizedEmail,
            userProducts,
            catalog,
            activeGateway,
        });
    } catch (err) {
        logger.error('Erro em /products (legado):', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// =============================================================================
// GET /api/user/app-config
// Retorna TODAS as configurações públicas que o app cliente precisa pra
// renderizar a home, perfil, login, gamificação, etc.
// Não exige login (algumas coisas são exibidas pré-login).
// =============================================================================
/**
 * GET /api/user/recent-sales
 * Retorna últimas N vendas reais (com produto), pra alimentar o ticker
 * em modo real_only/hybrid. NÃO retorna email/identificador de cliente.
 */
router.get('/recent-sales', async (req, res) => {
    try {
        const { rows } = await db.query(`
            SELECT ua.granted_at, p.name AS product
            FROM user_access ua
            INNER JOIN products p ON p.id = ua.product_id
            WHERE ua.status = 'active'
            ORDER BY ua.granted_at DESC
            LIMIT 12
        `);
        const sales = rows.map(r => ({
            product: r.product,
            when: r.granted_at,
        }));
        return res.json({ success: true, sales });
    } catch (err) {
        logger.error('Erro em /recent-sales:', err);
        return res.json({ success: true, sales: [] });
    }
});


router.get('/app-config', async (req, res) => {
    try {
        // Busca cada parte separadamente — se uma query falhar (ex: coluna nova
        // ainda não migrada), não derruba o app inteiro. Cada catch retorna {rows: []}
        // pra deixar o frontend renderizar mockup hardcoded.
        const safe = (q, params) => db.query(q, params).catch(err => {
            logger.warn('app-config query falhou (usando default):', err.message);
            return { rows: [] };
        });

        // Tenta hero com novas colunas; se falhar, faz query antiga
        // Slides vinculados a produto rascunho (is_published=false) também ficam
        // ocultos — evita que admin "esqueça" um banner apontando pra produto incompleto.
        const heroQuery = safe(`
            SELECT
                hs.id, hs.thumb_url, hs.title, hs.subtitle, hs.badge_text,
                hs.cta_text, hs.product_id, hs.display_order,
                hs.variant_group, hs.variant_weight
            FROM hero_slides hs
            LEFT JOIN products p ON p.id = hs.product_id
            WHERE hs.is_active = true
              AND (hs.product_id IS NULL OR (p.is_active = true AND p.is_published = true))
            ORDER BY hs.display_order, hs.id
        `).then(r => {
            if (r.rows.length > 0 || !r.__failed) return r;
            return safe(`
                SELECT hs.id, hs.thumb_url, hs.title, hs.subtitle, hs.badge_text,
                       hs.cta_text, hs.product_id, hs.display_order
                FROM hero_slides hs
                LEFT JOIN products p ON p.id = hs.product_id
                WHERE hs.is_active = true
                  AND (hs.product_id IS NULL OR (p.is_active = true AND p.is_published = true))
                ORDER BY hs.display_order, hs.id
            `);
        }).catch(() => safe(`
            SELECT id, thumb_url, title, subtitle, badge_text, cta_text, product_id, display_order
            FROM hero_slides
            WHERE is_active = true
            ORDER BY display_order, id
        `));

        const [configsResult, categoriesResult, heroResult, carouselsResult, carouselProductsResult] = await Promise.all([
            safe(`
                SELECT key, value FROM gamification_config
                WHERE key IN (
                    'app_config', 'login_config', 'profile_config', 'home_layout',
                    'levels_list', 'gifts_catalog', 'missions_list', 'reviews_list',
                    'wishes_config', 'dopamine_event', 'flash_offers', 'live_notifications'
                )
            `),
            safe(`
                SELECT id, slug, name, description, icon, display_order
                FROM categories
                WHERE is_active = true
                ORDER BY display_order, name
            `),
            heroQuery,
            safe(`
                SELECT id, title, subtitle, display_order
                FROM home_carousels
                WHERE is_active = true
                ORDER BY display_order, id
            `),
            safe(`
                SELECT
                    cp.carousel_id, cp.product_id, cp.display_order,
                    p.name, p.banner_url, p.price, p.description,
                    p.access_url, p.main_video_url, p.category_id
                FROM carousel_products cp
                INNER JOIN products p ON p.id = cp.product_id
                WHERE p.is_active = true
                  AND p.is_published = true
                ORDER BY cp.carousel_id, cp.display_order, cp.id
            `),
        ]);
        
        const configs = {};
        for (const row of configsResult.rows) {
            configs[row.key] = row.value;
        }
        
        // Defaults se a key não existir no banco (caso init-db não tenha sido rodado)
        if (!configs.app_config) configs.app_config = {};
        // Garante defaults pra todas as chaves (sobrescrevem só se ausentes)
        configs.app_config = {
            app_name: 'Membros Vip',
            app_tagline: 'Sua coleção de conteúdo VIP',
            primary_color: '#e50914',
            maintenance_mode: false,
            maintenance_message: 'Estamos fazendo melhorias. Volte em breve!',
            bonus_delay_minutes: 3,   // tempo até cofre/roleta/ticker aparecerem no 1º login
            show_continue_watching: false,
            label_cofre: '',
            label_roleta: '',
            label_desejos: '',
            label_xp: '',
            label_nivel: '',
            label_cofre_eyebrow: '',
            label_roleta_eyebrow: '',
            // Esteiras auto-loop
            carousel_speed_seconds: 30,
            carousel_paused: false,
            // Hero — estilo do título
            hero_title_style: 'shimmer-all',  // shimmer-all | shimmer-words | glow-red | plain
            hero_shimmer_enabled: true,
            hero_shimmer_color: '',
            // Cooldowns gamificação
            roleta_cooldown_days: 7,
            cofre_cooldown_hours: 24,
            // Quinta da Dopamina (também replicado em dopamine_event pra config dedicada)
            version: '1.0.0',
            ...configs.app_config,
        };
        if (!configs.live_notifications) configs.live_notifications = {
            enabled: false,           // default OFF — Danilo liga quando quiser
            mode: 'real_only',        // 'off' | 'fake' | 'real_only' | 'hybrid'
            visible_ms: 5000,
            gap_min_ms: 30000,
            gap_max_ms: 90000,
            initial_delay_ms: 8000,
            cities: ['SP', 'RJ', 'MG', 'BA', 'PR', 'RS', 'SC', 'GO', 'DF', 'CE', 'PE'],
            messages: [
                { template: '<strong>Alguém de {city}</strong> acabou de comprar', type: 'purchase' },
                { template: '<strong>{n} pessoas</strong> estão vendo isso agora', type: 'live' },
                { template: '<strong>{members}</strong> membros estão online', type: 'online' },
            ],
        };
        if (!configs.login_config) configs.login_config = {
            hero_title: 'Bem-vindo de volta',
            hero_subtitle: 'Entre com seu email pra acessar seus produtos',
            cta_text: 'Entrar',
            mailcheck_enabled: true,
            autologin_days: 90,
        };
        if (!configs.profile_config) configs.profile_config = {
            visible_cards: ['avatar', 'level', 'wishes', 'stats', 'streak', 'missions'],
            show_apelido_edit: true,
            show_avatar_upload: true,
            show_logout: true,
        };
        if (!configs.home_layout) configs.home_layout = { sections: [] };
        if (!configs.levels_list) configs.levels_list = { items: [] };
        if (!configs.gifts_catalog) configs.gifts_catalog = { items: [] };
        if (!configs.missions_list) configs.missions_list = { items: [] };
        if (!configs.reviews_list) configs.reviews_list = { items: [] };
        if (!configs.wishes_config) configs.wishes_config = {
            max_discount_percent: 30,
            xp_to_wishes_ratio: 10,
            min_wishes_to_use: 50,
        };
        if (!configs.dopamine_event) configs.dopamine_event = { active: false, weekday: 4 };
        if (!configs.flash_offers) configs.flash_offers = { items: [] };
        
        // Filtra ofertas: só ativas e dentro do período
        const now = new Date();
        const activeOffers = (configs.flash_offers.items || []).filter(o => {
            if (o.active === false) return false;
            if (o.start_at && new Date(o.start_at) > now) return false;
            if (o.end_at && new Date(o.end_at) < now) return false;
            return true;
        });
        
        // Filtra reviews ativos
        const activeReviews = (configs.reviews_list.items || []).filter(r => r.active !== false);
        
        // Filtra brindes ativos
        const activeGifts = (configs.gifts_catalog.items || []).filter(g => g.active !== false);
        
        // Filtra missões ativas
        const activeMissions = (configs.missions_list.items || []).filter(m => m.active !== false);
        
        // Filtra níveis ativos
        const activeLevels = (configs.levels_list.items || []).filter(lv => lv.active !== false);
        
        // Verifica se hoje é o dia da Quinta da Dopamina
        const dopamineEvent = configs.dopamine_event || {};
        const today = new Date().getDay();
        const isDopamineDay = dopamineEvent.active === true && today === (dopamineEvent.weekday ?? 4);
        
        // Monta carousels com seus produtos aninhados
        const productsByCarousel = {};
        for (const p of carouselProductsResult.rows) {
            if (!productsByCarousel[p.carousel_id]) productsByCarousel[p.carousel_id] = [];
            productsByCarousel[p.carousel_id].push({
                id: p.product_id,
                name: p.name,
                banner_url: p.banner_url,
                price: p.price,
                description: p.description,
                access_url: p.access_url,
                main_video_url: p.main_video_url,
                category_id: p.category_id,
            });
        }
        const carouselsWithProducts = carouselsResult.rows.map(c => ({
            id: c.id,
            title: c.title,
            subtitle: c.subtitle,
            display_order: c.display_order,
            products: productsByCarousel[c.id] || [],
        })).filter(c => c.products.length > 0); // só esteiras com produtos
        
        return res.json({
            success: true,
            app: configs.app_config,
            login: configs.login_config,
            profile: configs.profile_config,
            home_layout: configs.home_layout.sections || [],
            hero_slides: heroResult.rows,
            carousels: carouselsWithProducts,
            levels: activeLevels,
            gifts: activeGifts,
            missions: activeMissions,
            reviews: activeReviews,
            wishes: configs.wishes_config,
            dopamine: {
                ...dopamineEvent,
                is_today: isDopamineDay,
            },
            flash_offers: activeOffers,
            categories: categoriesResult.rows,
            live_notifications: configs.live_notifications,
            // Lista de produtos com progresso de visualização — vazia até ter player real
            continue_watching: [],
        });
    } catch (err) {
        logger.error('Erro em /app-config:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// =============================================================================
// TRACKING — clientes enviam eventos de comportamento
// =============================================================================
// POST /api/user/track/view  — view de produto (popula product_views)
// POST /api/user/track/event — evento genérico (cta_click, scroll_end, etc)
// Endpoints aceitam não-logados também (anônimos).

router.post('/track/view', async (req, res) => {
    try {
        const { product_id, duration_seconds, clicked_buy, clicked_access } = req.body || {};
        const email = req.user?.email || null;
        const pid = parseInt(product_id, 10);
        if (!pid) return res.status(400).json({ success: false, error: 'product_id obrigatório' });

        await db.query(`
            INSERT INTO product_views (product_id, customer_email, has_access, duration_seconds, clicked_buy, clicked_access)
            VALUES ($1, $2, $3, $4, $5, $6)
        `, [pid, email, false, parseInt(duration_seconds, 10) || 0, !!clicked_buy, !!clicked_access]);
        return res.json({ success: true });
    } catch (err) {
        logger.error('track/view falhou:', err);
        return res.json({ success: false });
    }
});

router.post('/track/event', async (req, res) => {
    try {
        const { type, product_id, metadata } = req.body || {};
        if (!type || typeof type !== 'string') return res.status(400).json({ success: false, error: 'type obrigatório' });
        const email = req.user?.email || null;
        const pid = product_id ? parseInt(product_id, 10) : null;
        const meta = (metadata && typeof metadata === 'object') ? metadata : {};

        await db.query(`
            INSERT INTO tracking_events (event_type, customer_email, product_id, metadata)
            VALUES ($1, $2, $3, $4)
        `, [String(type).slice(0, 60), email, pid, meta]);
        return res.json({ success: true });
    } catch (err) {
        logger.error('track/event falhou:', err);
        return res.json({ success: false });
    }
});


// =============================================================================
// PUSH SUBSCRIPTIONS (Web Push API)
// =============================================================================

router.post('/push/subscribe', async (req, res) => {
    try {
        const { endpoint, keys, userAgent } = req.body || {};
        if (!endpoint || !keys?.p256dh || !keys?.auth) {
            return res.status(400).json({ success: false, error: 'subscription inválida' });
        }
        const email = req.user?.email || null;
        await db.query(`
            INSERT INTO push_subscriptions (customer_email, endpoint, p256dh, auth, user_agent, last_used_at)
            VALUES ($1, $2, $3, $4, $5, NOW())
            ON CONFLICT (endpoint) DO UPDATE
            SET customer_email = EXCLUDED.customer_email,
                p256dh = EXCLUDED.p256dh,
                auth = EXCLUDED.auth,
                user_agent = EXCLUDED.user_agent,
                last_used_at = NOW()
        `, [email, endpoint, keys.p256dh, keys.auth, (userAgent || '').slice(0, 300)]);
        return res.json({ success: true });
    } catch (err) {
        logger.error('push/subscribe falhou:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

router.post('/push/unsubscribe', async (req, res) => {
    try {
        const { endpoint } = req.body || {};
        if (!endpoint) return res.status(400).json({ success: false, error: 'endpoint obrigatório' });
        await db.query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [endpoint]);
        return res.json({ success: true });
    } catch (err) {
        return res.json({ success: true });
    }
});

// GET /api/user/push/vapid-key — chave pública pra subscription do client
router.get('/push/vapid-key', async (req, res) => {
    try {
        const { rows } = await db.query(`SELECT value FROM system_settings WHERE key = 'vapid_public_key'`);
        const pub = rows[0]?.value;
        if (!pub) return res.json({ success: false, error: 'Push ainda não configurado' });
        // value é JSONB — pode ser string com aspas
        const key = typeof pub === 'string' ? pub.replace(/^"|"$/g, '') : pub;
        return res.json({ success: true, publicKey: key });
    } catch (err) {
        return res.json({ success: false });
    }
});


// =============================================================================
// PREVIEW ANÔNIMO — sessão temporária pra modo funíl (sem email real)
// =============================================================================
//
// Quando cliente abre /f/SLUG, frontend chama esse endpoint pra ter uma
// "sessão fake" só pro app funcionar (gamificação, perfil, etc. não quebram).
// Esse usuário não tem acesso a produtos e NÃO aparece em métricas.
//

// POST /api/user/login/promote — converte sessão anônima em email real
// Body: { email, skipSuggestion?, funnel_slug? }
// Igual ao /login normal, mas registra origem do funíl pra tracking.
router.post('/login/promote', async (req, res) => {
    const { email, skipSuggestion, funnel_slug } = req.body || {};
    if (!email) return res.status(400).json({ success: false, error: 'Email obrigatório' });
    try {
        let result;
        if (skipSuggestion) {
            result = await forceLoginWithoutSuggestion(email);
        } else {
            result = await loginClient(email);
        }
        if (!result.success) {
            return res.json(result);
        }
        // Login OK — registra origem do funíl
        if (funnel_slug) {
            try {
                await db.query(`
                    UPDATE funnel_visits
                    SET converted = true, converted_at = NOW(), customer_email = $2
                    WHERE funnel_slug = $1
                      AND id = (
                        SELECT id FROM funnel_visits
                        WHERE funnel_slug = $1 AND (converted = false OR customer_email IS NULL)
                        ORDER BY visited_at DESC LIMIT 1
                      )
                `, [String(funnel_slug).toLowerCase().slice(0,80), result.email]);
            } catch(_) {}
        }
        res.cookie(USER_COOKIE_NAME, result.token, USER_COOKIE_OPTIONS);
        return res.json({
            success: true,
            email: result.email,
            productsCount: result.productsCount,
        });
    } catch (err) {
        logger.error('Erro em /login/promote:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


router.post('/login/anon', async (req, res) => {
    try {
        const slug = (req.body?.funnel_slug || '').toLowerCase().slice(0, 80) || null;
        const rand = require('crypto').randomBytes(8).toString('hex');
        const anonEmail = 'anon_' + rand + '@preview.local';
        // Token JWT igual ao login normal, mas marcado como anônimo
        const jwt = require('jsonwebtoken');
        const token = jwt.sign(
            { email: anonEmail, type: 'user_anon', funnel: slug },
            process.env.JWT_SECRET + ':user',
            { expiresIn: '2h' }
        );
        res.cookie(USER_COOKIE_NAME, token, USER_COOKIE_OPTIONS);
        return res.json({ success: true, email: anonEmail, anonymous: true, funnel: slug });
    } catch (err) {
        logger.error('Erro em /login/anon:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// =============================================================================
// FUNÍS — landing customizada por link
// =============================================================================

// GET /api/user/funnel/:slug — dados públicos da landing
router.get('/funnel/:slug', async (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase().slice(0, 80);
    if (!slug) return res.status(400).json({ success: false, error: 'Slug inválido' });
    try {
        const { rows } = await db.query(`
            SELECT f.id, f.slug, f.name, f.description,
                   f.featured_product_id, f.video_call_id,
                   p.id AS product_id, p.name AS product_name,
                   p.description AS product_description, p.banner_url AS product_banner,
                   p.price AS product_price,
                   v.id AS call_id, v.slug AS call_slug, v.category AS call_category,
                   v.model_name AS call_model_name, v.model_photo AS call_model_photo,
                   v.video_url AS call_video_url, v.redirect_link AS call_redirect_link,
                   v.cta_text AS call_cta_text, v.trigger_delay_sec AS call_trigger_delay_sec,
                   COALESCE(v.cta_type, 'home') AS call_cta_type, v.cta_target_id AS call_cta_target_id
            FROM funnels f
            LEFT JOIN products p ON p.id = f.featured_product_id AND p.is_active = true
            LEFT JOIN video_calls v ON v.id = f.video_call_id AND v.active = true
            WHERE f.slug = $1 AND f.active = true
            LIMIT 1
        `, [slug]);
        if (!rows.length) return res.json({ success: true, funnel: null });
        const r = rows[0];
        const funnel = {
            id: r.id, slug: r.slug, name: r.name, description: r.description,
            featured_product: r.product_id ? {
                id: r.product_id, name: r.product_name, description: r.product_description,
                banner_url: r.product_banner, price: parseFloat(r.product_price || 0),
            } : null,
            video_call: r.call_id ? {
                id: r.call_id, slug: r.call_slug, category: r.call_category,
                model_name: r.call_model_name, model_photo: r.call_model_photo,
                video_url: r.call_video_url, redirect_link: r.call_redirect_link,
                cta_text: r.call_cta_text, trigger_delay_sec: r.call_trigger_delay_sec,
                cta_type: r.call_cta_type || 'home',
                cta_target_id: r.call_cta_target_id || null,
                trigger_type: 'on_login',
            } : null,
        };
        // Registra visita
        try {
            await db.query(
                `INSERT INTO funnel_visits (funnel_id, funnel_slug, ip, user_agent) VALUES ($1, $2, $3, $4)`,
                [r.id, slug, (req.ip || '').slice(0, 45), (req.headers['user-agent'] || '').slice(0, 500)]
            );
        } catch(_) {}
        return res.json({ success: true, funnel });
    } catch (err) {
        logger.error('Erro buscando funíl:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

// GET /api/user/funnel/:slug/sequence?email=X — retorna etapas do funíl
// Filtra etapas com chamada já vista pelo cliente (não repete).
router.get('/funnel/:slug/sequence', async (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase().slice(0, 80);
    const email = (req.query.email || '').toLowerCase().trim().slice(0, 255);
    if (!slug) return res.json({ success: true, steps: [] });
    try {
        const { rows: f } = await db.query(`SELECT id FROM funnels WHERE slug = $1 AND active = true LIMIT 1`, [slug]);
        if (!f.length) return res.json({ success: true, steps: [] });
        const funnelId = f[0].id;
        const { rows: steps } = await db.query(`
            SELECT fs.id, fs.type, fs.delay_seconds, fs.video_call_id, fs.product_id,
                   fs.title, fs.message,
                   (
                       SELECT json_build_object(
                           'id', vc.id, 'slug', vc.slug, 'category', vc.category,
                           'model_name', vc.model_name, 'model_photo', vc.model_photo,
                           'video_url', vc.video_url, 'redirect_link', vc.redirect_link,
                           'cta_text', vc.cta_text, 'trigger_delay_sec', vc.trigger_delay_sec,
                           'cta_type', COALESCE(vc.cta_type, 'home'),
                           'cta_target_id', vc.cta_target_id
                       ) FROM video_calls vc WHERE vc.id = fs.video_call_id AND vc.active = true
                   ) AS video_call
            FROM funnel_steps fs
            WHERE fs.funnel_id = $1 AND fs.active = true
            ORDER BY fs.step_order, fs.id
        `, [funnelId]);

        // Se tem email, filtra chamadas j\u00e1 vistas
        let seenIds = new Set();
        if (email) {
            try {
                const { rows: seen } = await db.query(
                    `SELECT video_call_id FROM customer_call_history WHERE LOWER(customer_email) = $1`,
                    [email]
                );
                seenIds = new Set(seen.map(r => r.video_call_id));
            } catch(_) {}
        }

        const filtered = steps.filter(s => {
            if (s.type === 'video_call' && s.video_call_id && seenIds.has(s.video_call_id)) return false;
            return true;
        });
        return res.json({ success: true, steps: filtered });
    } catch (err) {
        logger.error('Erro pegando seq do fun\u00edl:', err);
        return res.json({ success: true, steps: [] });
    }
});

// POST /api/user/calls/:id/seen — marca chamada como vista pelo cliente
router.post('/calls/:id/seen', async (req, res) => {
    const callId = parseInt(req.params.id, 10);
    const email = (req.body?.email || '').toLowerCase().trim().slice(0, 255);
    const funnelSlug = (req.body?.funnel_slug || '').toLowerCase().slice(0, 80) || null;
    if (!callId || !email) return res.json({ success: false });
    try {
        await db.query(`
            INSERT INTO customer_call_history (customer_email, video_call_id, funnel_slug)
            VALUES ($1, $2, $3)
            ON CONFLICT (customer_email, video_call_id) DO NOTHING
        `, [email, callId, funnelSlug]);
        return res.json({ success: true });
    } catch (err) {
        logger.error('Erro marcando chamada vista:', err);
        return res.json({ success: false });
    }
});

// POST /api/user/funnel/:slug/convert — marca conversão (chamado após login)
router.post('/funnel/:slug/convert', async (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase().slice(0, 80);
    const email = (req.body?.email || '').toLowerCase().trim().slice(0, 255);
    if (!slug || !email) return res.json({ success: false });
    try {
        await db.query(`
            UPDATE funnel_visits
            SET converted = true, converted_at = NOW(), customer_email = $2
            WHERE funnel_slug = $1
              AND id = (
                SELECT id FROM funnel_visits
                WHERE funnel_slug = $1 AND converted = false
                ORDER BY visited_at DESC LIMIT 1
              )
        `, [slug, email]);
        return res.json({ success: true });
    } catch (err) {
        logger.error('Erro convert funíl:', err);
        return res.json({ success: false });
    }
});


// =============================================================================
// VIDEO CALLS — chamada ativa pra disparar após login
// =============================================================================

router.get('/active-call', optionalUser, async (req, res) => {
    try {
        const email = (req.query.email || req.user?.email || '').toLowerCase().trim().slice(0, 255);
        const { rows } = await db.query(`
            SELECT vc.id, vc.name, vc.slug, vc.category, vc.model_name, vc.model_photo,
                   vc.video_url, vc.redirect_link, vc.cta_text,
                   COALESCE(vc.cta_type, 'home') as cta_type, vc.cta_target_id,
                   vc.trigger_type, vc.trigger_delay_sec
            FROM video_calls vc
            WHERE vc.active = true
              AND vc.trigger_type = 'on_login'
              AND NOT EXISTS (SELECT 1 FROM funnels f WHERE f.video_call_id = vc.id)
              AND NOT EXISTS (SELECT 1 FROM products p WHERE p.video_call_id = vc.id)
              AND NOT EXISTS (SELECT 1 FROM funnel_steps fs WHERE fs.video_call_id = vc.id)
            ORDER BY vc.created_at DESC
            LIMIT 1
        `);
        if (!rows.length) return res.json({ success: true, call: null });
        const call = rows[0];
        // Marca se cliente j\u00e1 viu essa chamada
        if (email) {
            try {
                const { rows: seen } = await db.query(
                    `SELECT 1 FROM customer_call_history WHERE LOWER(customer_email) = $1 AND video_call_id = $2 LIMIT 1`,
                    [email, call.id]
                );
                call.already_seen = seen.length > 0;
            } catch(_) {}
        }
        return res.json({ success: true, call });
    } catch (err) {
        logger.error('Erro buscando chamada ativa:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// =============================================================================
// REFERRALS — link de indicação do cliente pro bot Telegram
// =============================================================================

router.get('/referral/code', requireUser, async (req, res) => {
    const email = req.user.email;
    try {
        // Gera/recupera código único do cliente baseado em hash do email
        const hash = require('crypto').createHash('sha256').update(email + '|' + (process.env.JWT_SECRET || 'salt')).digest('hex').slice(0, 10);
        const code = 'ref_' + hash;
        // Conta indicações desse referrer
        const { rows } = await db.query(`
            SELECT
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'converted')::int AS converted,
              COALESCE(SUM(reward_desejos) FILTER (WHERE status = 'rewarded'), 0)::int AS desejos_won
            FROM referrals
            WHERE LOWER(referrer_email) = $1
        `, [email]);
        return res.json({
            success: true,
            code,
            stats: rows[0] || { total: 0, converted: 0, desejos_won: 0 },
        });
    } catch (err) {
        logger.error('referral/code falhou:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


// =============================================================================
// GAMIFICATION STATE — Sync server-side do progresso do cliente
// Substitui o localStorage-only que resetava em cada limpeza de cache.
// Schema: customers.metadata.gami_state = {
//   activeTimeMs, xp, levelId, completedActions: { firstLogin, addedPhoto,
//   addedName, openedCofreFirstTime, ... }, missionProgress: { ... },
//   lastDailySpinAt, streak, etc
// }
// =============================================================================

// GET /api/user/gami-state — retorna o estado salvo no servidor
router.get('/gami-state', requireUser, async (req, res) => {
    const email = req.user.email;
    try {
        const { rows: [c] } = await db.query(
            `SELECT metadata FROM customers WHERE LOWER(email) = $1`,
            [email]
        );
        const meta = c?.metadata || {};
        const gami = meta.gami_state || {
            activeTimeMs: 0,
            xp: 0,
            levelId: 'lv1',
            completedActions: {},
            missionProgress: {},
            streak: 0,
            lastSeenDate: null,
            lastDailySpinAt: null,
            firstLoadAt: new Date().toISOString(),
        };
        return res.json({ success: true, gami_state: gami });
    } catch (err) {
        logger.error('Erro lendo gami-state:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

// PUT /api/user/gami-state — salva o estado (cliente envia o objeto inteiro)
// Limita tamanho pra evitar abuse.
router.put('/gami-state', requireUser, async (req, res) => {
    const email = req.user.email;
    const incoming = req.body?.gami_state;
    if (!incoming || typeof incoming !== 'object') {
        return res.status(400).json({ success: false, error: 'gami_state obrigatório' });
    }
    // Limita campos permitidos pra evitar bypass de XP via API
    const allowed = ['activeTimeMs', 'xp', 'levelId', 'completedActions',
        'missionProgress', 'streak', 'lastSeenDate', 'lastDailySpinAt',
        'firstLoadAt', 'cofreOpenedAt', 'lastLevelUpAt'];
    const sanitized = {};
    for (const k of allowed) {
        if (incoming[k] !== undefined) sanitized[k] = incoming[k];
    }
    // Valida tamanho (máx 10KB de JSON)
    const json = JSON.stringify(sanitized);
    if (json.length > 10240) {
        return res.status(400).json({ success: false, error: 'Estado muito grande' });
    }
    try {
        await db.query(`
            UPDATE customers
            SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('gami_state', $1::jsonb)
            WHERE LOWER(email) = $2
        `, [json, email]);
        return res.json({ success: true });
    } catch (err) {
        logger.error('Erro salvando gami-state:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});

// POST /api/user/gami-state/action — registra uma ação atômica e ganha XP
// Body: { action: 'first_login' | 'added_photo' | 'added_name' | 'opened_cofre' | ... }
// Retorna: { gami_state, xp_gained, leveled_up: boolean, new_level_id? }
router.post('/gami-state/action', requireUser, async (req, res) => {
    const email = req.user.email;
    const { action } = req.body || {};
    if (!action || typeof action !== 'string') {
        return res.status(400).json({ success: false, error: 'action obrigatória' });
    }

    // Tabela de XP por ação (futuramente vem do gamification_config)
    const ACTION_XP = {
        first_login: 40,
        added_photo: 40,
        added_name: 40,
        opened_cofre_first: 80,
        explored_5_products: 80,
        favorited_3_products: 60,
        login_day_2: 80,
        login_day_3: 80,
        spun_roleta: 200,
        first_purchase: 300,
    };
    const xpGain = ACTION_XP[action] || 0;
    if (xpGain === 0) {
        return res.status(400).json({ success: false, error: 'action desconhecida' });
    }

    try {
        // Lê estado atual
        const { rows: [c] } = await db.query(
            `SELECT metadata FROM customers WHERE LOWER(email) = $1`,
            [email]
        );
        const meta = c?.metadata || {};
        const gami = meta.gami_state || { xp: 0, levelId: 'lv1', completedActions: {} };
        gami.completedActions = gami.completedActions || {};

        // Idempotência: se ação já foi feita, não dá XP de novo (one-time actions)
        const oneTime = ['first_login', 'added_photo', 'added_name', 'opened_cofre_first',
            'explored_5_products', 'favorited_3_products', 'first_purchase'];
        if (oneTime.includes(action) && gami.completedActions[action]) {
            return res.json({ success: true, gami_state: gami, xp_gained: 0, already_done: true });
        }

        gami.completedActions[action] = new Date().toISOString();
        gami.xp = (gami.xp || 0) + xpGain;

        // Lê níveis configurados
        const { rows: [levelsRow] } = await db.query(
            `SELECT value FROM gamification_config WHERE key = 'levels_list'`
        );
        const levels = levelsRow?.value?.items || [];
        const sortedLevels = [...levels].sort((a, b) => (a.xp_required || 0) - (b.xp_required || 0));
        let newLevelId = gami.levelId;
        for (const lv of sortedLevels) {
            if (gami.xp >= (lv.xp_required || 0)) newLevelId = lv.id;
        }
        const leveledUp = newLevelId !== gami.levelId;
        if (leveledUp) {
            gami.levelId = newLevelId;
            gami.lastLevelUpAt = new Date().toISOString();
        }

        // Salva
        await db.query(`
            UPDATE customers
            SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('gami_state', $1::jsonb)
            WHERE LOWER(email) = $2
        `, [JSON.stringify(gami), email]);

        return res.json({
            success: true,
            gami_state: gami,
            xp_gained: xpGain,
            leveled_up: leveledUp,
            new_level_id: leveledUp ? newLevelId : null,
        });
    } catch (err) {
        logger.error('Erro processando action:', err);
        return res.status(500).json({ success: false, error: 'Erro interno' });
    }
});


module.exports = router;
