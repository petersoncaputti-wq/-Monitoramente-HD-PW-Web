import { clientIpKeyGenerator } from '../rate-limit-ip.mjs';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireUser } from '../auth.mjs';
import { createDetailClient, ReportingDetailError } from '../services/kartado-reporting-detail.service.mjs';

export function createReportingDetailRouter({ authenticate = requireUser, client = createDetailClient() } = {}) {
  const router = Router();
  router.use(authenticate);
  router.use(
    rateLimit({
      keyGenerator: clientIpKeyGenerator,
      windowMs: 60000,
      limit: 60,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
    }),
  );
  router.get('/:uuid', async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store').json(await client.get(req.query.company, req.params.uuid));
    } catch (error) {
      next(error);
    }
  });
  router.get('/:uuid/arquivos', async (req, res, next) => {
    try {
      res
        .set('Cache-Control', 'no-store')
        .json(await client.files(req.query.company, req.params.uuid, Number(req.query.page || 1)));
    } catch (error) {
      next(error);
    }
  });
  // Foto (Databricks): confere o vínculo e redireciona para o endereço temporário no S3.
  router.get('/:uuid/arquivos/:file/abrir', async (req, res, next) => {
    try {
      if (!client.photo) throw new ReportingDetailError('Foto indisponível nesta fonte de dados.', 404);
      const target = await client.photo(req.query.company, req.params.uuid, req.params.file);
      res.set('Cache-Control', 'no-store').redirect(302, target);
    } catch (error) {
      next(error);
    }
  });
  router.use((error, _req, res, _next) => {
    const known = error instanceof ReportingDetailError;
    res
      .status(known ? error.status : 502)
      .json({ success: false, error: known ? error.message : 'Não foi possível consultar os dados do apontamento.' });
  });
  return router;
}
export default createReportingDetailRouter();
