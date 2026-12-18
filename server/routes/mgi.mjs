import express, { Router } from 'express';
import { requireUser, requireAdmin } from '../auth.mjs';
import { query } from '../db.mjs';
import { parseMgiZip, selectMgiPayload } from '../services/mgi-import.service.mjs';
import { parseMgiXlsx } from '../services/mgi-xlsx.service.mjs';
import { consolidateMgiImports } from '../services/mgi-data.service.mjs';

export function createMgiRouter({ execute = query, authenticate = requireUser, admin = requireAdmin } = {}) {
  const router = Router();
  const query = execute;
  router.use(authenticate);
  router.delete('/', admin, express.json({ limit: '1kb' }), async (request, response) => {
    if (request.body?.confirmation !== 'LIMPAR MGI')
      return response.status(400).json({ error: 'Digite LIMPAR MGI para confirmar.' });
    try {
      const result = await query('DELETE FROM public.totvs_imports');
      response.json({ deleted: result.rowCount });
    } catch (error) {
      if (error.code === '42501')
        return response.status(403).json({
          error:
            'O usuário do banco precisa de permissão DELETE na tabela de importações do MGI. Solicite ao administrador do Azure.',
        });
      throw error;
    }
  });
  router.get('/', async (_request, response) => {
    const result = await query(
      "select id, report_period, source_updated_at, imported_at, payload->>'kind' as kind, payload->'lists'->'categories' as categories from totvs_imports order by report_period desc, imported_at desc, id desc limit 200",
    );
    response.json(result.rows);
  });
  router.get('/consolidated', async (_request, response) => {
    const result = await query(
      "select id, payload from totvs_imports where payload->>'kind' = 'detailed' order by imported_at desc, id desc",
    );
    response.json(consolidateMgiImports(result.rows) ?? { id: 'consolidated', payload: null });
  });
  router.get('/:id', async (request, response) => {
    if (!/^\d+$/.test(request.params.id)) return response.status(400).json({ error: 'Importação inválida.' });
    const result = await query('select id, payload from totvs_imports where id = $1', [request.params.id]);
    if (!result.rows[0]) return response.status(404).json({ error: 'Importação não encontrada.' });
    response.json(result.rows[0]);
  });
  router.post(
    '/',
    admin,
    express.raw({
      type: ['application/zip', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      limit: '10mb',
    }),
    async (request, response) => {
      let payload;
      try {
        if (!Buffer.isBuffer(request.body)) throw new Error('Envie um arquivo ZIP.');
        if (request.is('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')) {
          payload = parseMgiXlsx(request.body, String(request.query.scope || 'all'));
        } else {
          const parsed = parseMgiZip(request.body, String(request.query.period || ''), { mgiOnly: true });
          payload = selectMgiPayload(parsed);
        }
      } catch (error) {
        return response.status(400).json({ error: error.message || 'ZIP inválido.' });
      }
      const result = await query(
        `insert into totvs_imports (report_period, source_updated_at, imported_by, payload)
     values ($1,$2,$3,$4) ${
       payload.kind === 'detailed'
         ? ''
         : `on conflict (report_period) where (payload->>'kind' is distinct from 'detailed')
     do update set payload = excluded.payload, source_updated_at = excluded.source_updated_at,
       imported_by = excluded.imported_by, imported_at = now()
     where totvs_imports.payload->>'kind' is distinct from 'detailed'`
     }
     returning id, payload`,
        [payload.reportPeriod, payload.sourceUpdatedAt, request.user.id, JSON.stringify(payload)],
      );
      if (!result.rows[0])
        return response
          .status(503)
          .json({ error: 'O armazenamento MGI precisa ser atualizado pelo administrador antes de importar.' });
      response.json(result.rows[0]);
    },
  );
  router.use((error, _request, response, next) => {
    if (error.code === '42P01')
      return response.status(503).json({ error: 'O armazenamento do painel MGI ainda não foi preparado.' });
    if (error.code === '42P10' || error.code === '23505')
      return response
        .status(503)
        .json({ error: 'O armazenamento MGI precisa ser atualizado pelo administrador antes de importar.' });
    next(error);
  });
  return router;
}
export default createMgiRouter();
