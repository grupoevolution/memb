/**
 * =============================================================================
 * routes/health.js — Health check endpoint
 * =============================================================================
 *
 * Usado por:
 *   - Docker HEALTHCHECK
 *   - EasyPanel (verifica se o container está saudável)
 *   - Você mesmo, pra confirmar que tá tudo rodando
 *
 * =============================================================================
 */

const express = require('express');
const router = express.Router();
const db = require('../db');


/**
 * GET /health
 * Verifica se servidor e banco estão funcionando.
 */
router.get('/', async (req, res) => {
    const health = {
        status: 'ok',
        timestamp: new Date().toISOString(),
        version: '2.0.0',
        phase: 'Fase 0 — Fundação',
        uptime_seconds: Math.floor(process.uptime()),
        node_version: process.version,
        environment: process.env.NODE_ENV || 'development',
    };
    
    // Testa banco
    try {
        const start = Date.now();
        await db.query('SELECT 1');
        health.database = {
            status: 'connected',
            latency_ms: Date.now() - start,
        };
    } catch (err) {
        health.status = 'degraded';
        health.database = {
            status: 'error',
            error: err.message,
        };
        return res.status(503).json(health);
    }
    
    return res.json(health);
});


module.exports = router;
