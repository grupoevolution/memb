/**
 * =============================================================================
 * lib/gateways/kirvano.js — Adaptador Kirvano
 * =============================================================================
 *
 * Valida o webhook da Kirvano e traduz o payload para o formato normalizado
 * que o sales-processor entende.
 *
 * Como a Kirvano valida webhooks:
 *   A Kirvano envia um campo "Token" configurado no painel dela.
 *   Esse token vem no header HTTP (geralmente X-Kirvano-Token ou similar)
 *   ou no corpo do request. O valor tem que bater com KIRVANO_WEBHOOK_SECRET
 *   configurado aqui nas variáveis de ambiente.
 *
 * Mapeamento de eventos:
 *   SALE_APPROVED    → approved
 *   SALE_REFUNDED    → refunded
 *   SALE_CHARGEBACK  → chargeback
 *   SALE_REFUSED     → refused
 *   SALE_CANCELED    → canceled
 *
 * =============================================================================
 */

const { logger } = require('../logger');
const { getSecret } = require('../gateway-secrets');


/**
 * Valida se o webhook veio realmente da Kirvano.
 *
 * Lê o secret do banco (configurado pelo admin) com fallback pro env.
 *
 * @returns {Promise<boolean>} true se válido
 */
async function validateKirvanoSignature(req) {
    const expected = await getSecret('kirvano');
    
    // Se não configurou o secret, aceita tudo (modo dev)
    // IMPORTANTE: em produção, SEMPRE configure o secret!
    if (!expected || expected.trim() === '') {
        logger.warn('Kirvano webhook secret não configurado — aceitando sem validação. CONFIGURE EM PRODUÇÃO!');
        return true;
    }
    
    // Tenta várias fontes possíveis do token
    const candidates = [
        req.headers['x-kirvano-token'],
        req.headers['x-webhook-token'],
        req.headers['x-kirvano-signature'],
        req.headers['authorization']?.replace(/^Bearer\s+/i, ''),
        req.body?.token,
        req.body?.webhook_token,
        req.query?.token,
    ].filter(Boolean);
    
    return candidates.some(token => timingSafeEqual(token, expected));
}


/**
 * Comparação de strings imune a timing attacks.
 */
function timingSafeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length !== b.length) return false;
    let result = 0;
    for (let i = 0; i < a.length; i++) {
        result |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return result === 0;
}


/**
 * Mapeia o evento da Kirvano para o formato normalizado.
 */
function mapKirvanoEvent(eventName, status) {
    const event = (eventName || '').toUpperCase();
    const stat = (status || '').toUpperCase();
    
    if (event === 'SALE_APPROVED' || stat === 'APPROVED') return 'approved';
    if (event === 'SALE_REFUNDED' || stat === 'REFUNDED') return 'refunded';
    if (event === 'SALE_CHARGEBACK' || stat === 'CHARGEBACK') return 'chargeback';
    if (event === 'SALE_CANCELED' || stat === 'CANCELED') return 'canceled';
    if (event === 'SALE_REFUSED' || stat === 'REFUSED') return 'refused';
    if (event === 'SALE_EXPIRED' || stat === 'EXPIRED') return 'canceled';
    
    return null;
}


/**
 * Converte "R$ 20,00" para 20.00 (número).
 */
function parsePrice(priceStr) {
    if (typeof priceStr === 'number') return priceStr;
    if (!priceStr) return 0;
    
    const cleaned = String(priceStr)
        .replace(/R\$\s*/i, '')
        .replace(/\./g, '')      // remove separador de milhar
        .replace(/,/g, '.')      // vírgula decimal vira ponto
        .trim();
    
    const num = parseFloat(cleaned);
    return isNaN(num) ? 0 : num;
}


/**
 * Normaliza um payload da Kirvano para o formato universal.
 *
 * Payload Kirvano tem esta estrutura (baseado no exemplo real):
 *   {
 *     event: "SALE_APPROVED",
 *     status: "APPROVED",
 *     sale_id: "86DEWNRQ",
 *     total_price: "R$ 20,00",
 *     customer: { email, name, phone_number, document },
 *     products: [{ id, name, offer_id, offer_name, ... }],
 *     ...
 *   }
 */
function normalizeKirvanoPayload(payload) {
    const event = mapKirvanoEvent(payload.event, payload.status);
    
    if (!event) {
        return {
            valid: false,
            reason: `Evento desconhecido: event='${payload.event}', status='${payload.status}'`,
        };
    }
    
    const customer = payload.customer || {};
    const products = Array.isArray(payload.products) ? payload.products : [];
    
    return {
        valid: true,
        data: {
            gateway: 'kirvano',
            event,
            sale_id: payload.sale_id || payload.checkout_id,
            sale_amount: parsePrice(payload.total_price),
            customer: {
                email: customer.email,
                name: customer.name,
                phone: customer.phone_number,
                document: customer.document,
            },
            items: products.map(p => ({
                offer_id: p.offer_id,
                offer_name: p.offer_name,
                product_name: p.name,
                is_order_bump: p.is_order_bump || false,
            })),
            raw: payload,
        },
    };
}


module.exports = {
    validateKirvanoSignature,
    normalizeKirvanoPayload,
    mapKirvanoEvent,
    parsePrice,
};
