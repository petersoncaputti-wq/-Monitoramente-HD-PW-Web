import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAdmin, requireUser } from '../auth.mjs';
import { clientIpKeyGenerator } from '../rate-limit-ip.mjs';
import { PropellerError, propellerStore } from '../services/propeller.service.mjs';

// Propeller: o painel lê o resumo em memória; a coleta roda em segundo plano.
export function createPropellerRouter({ authenticate = requireUser, store = propellerStore } = {}) {
  const router = Router();
  router.use(authenticate);
  router.use(
    rateLimit({
      keyGenerator: clientIpKeyGenerator,
      windowMs: 60_000,
      limit: 120,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
    }),
  );

  router.get('/resumo', (_req, res) => {
    const state = store.state();
    // Primeira consulta após o deploy: dispara a coleta se ainda não houver dados.
    if (state.configured && !state.summary && !state.running && !state.error) void store.refresh();
    res.set('Cache-Control', 'no-store').json({ success: true, ...store.state() });
  });

  // Consultas sob demanda de um levantamento validado contra a última coleta.
  const surveyRoute = (label, action) => async (req, res) => {
    const { siteId, surveyId } = req.params;
    const valid = (value) => /^[A-Za-z0-9_-]{1,64}$/.test(value);
    if (!valid(siteId) || !valid(surveyId)) {
      res.status(400).json({ success: false, error: 'Identificador inválido.' });
      return;
    }
    try {
      res.set('Cache-Control', 'no-store').json({ success: true, ...(await action(siteId, surveyId)) });
    } catch (error) {
      const status = error instanceof PropellerError && error.status === 404 ? 404 : 502;
      if (status !== 404) console.error(`[Propeller] Falha ao consultar ${label}:`, error?.message || error);
      res.status(status).json({
        success: false,
        error: status === 404 ? 'Levantamento não encontrado.' : 'Não foi possível consultar a Propeller agora.',
      });
    }
  };

  router.get(
    '/sites/:siteId/levantamentos/:surveyId/arquivos',
    surveyRoute('arquivos', async (siteId, surveyId) => ({ files: await store.surveyFiles(siteId, surveyId) })),
  );
  router.get(
    '/sites/:siteId/levantamentos/:surveyId/geometria',
    surveyRoute('geometria', (siteId, surveyId) => store.surveyGeometry(siteId, surveyId)),
  );

  router.post('/atualizar', requireAdmin, (_req, res) => {
    if (!store.config.configured) {
      res.status(503).json({ success: false, error: 'Integração Propeller não configurada.' });
      return;
    }
    void store.refresh();
    res.set('Cache-Control', 'no-store').json({ success: true, ...store.state() });
  });

  return router;
}

export default createPropellerRouter();
