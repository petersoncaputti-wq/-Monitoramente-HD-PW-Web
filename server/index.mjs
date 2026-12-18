// Deve ser o primeiro import: carrega .env.local antes dos demais módulos.
import './load-env.mjs';
import kartadoTicketsRouter from './routes/kartado-tickets.mjs';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { query } from './db.mjs';
import { useBodyParsers } from './body-parsers.mjs';
import { contentSecurityPolicy, cspReportRouter } from './csp.mjs';
import authRouter from './routes/auth.mjs';
import samlRouter from './routes/saml.mjs';
import adminUsersRouter from './routes/admin-users.mjs';
import dataRouter from './routes/data.mjs';
import ticketsRouter from './routes/tickets.mjs';
import importsRouter from './routes/imports.mjs';
import storageReadingsRouter from './routes/storage-readings.mjs';
import { kartadoRouter } from './routes/kartado.mjs';
import { requireUser } from './auth.mjs';
import { createSystemAccess } from './system-access.mjs';
import { httpErrorHandler } from './http-error.mjs';
import mgiRouter from './routes/mgi.mjs';
import ecoRouter from './routes/kartado-eco.mjs';
import auditRouter from './routes/kartado-audit.mjs';
import inventoryRouter from './routes/kartado-inventory.mjs';
import reportingDetailsRouter from './routes/kartado-reporting-details.mjs';
import reportingMapRouter from './routes/kartado-reporting-map.mjs';
import { auditWorker } from './services/kartado-audit-jobs.mjs';
import { persistentInventory } from './services/kartado-inventory-snapshots.mjs';
import { mapWorker } from './services/kartado-map-snapshots.mjs';
import propellerRouter from './routes/propeller.mjs';
import { propellerStore } from './services/propeller.service.mjs';

const app = express();
const port = Number(process.env.PORT || 8080);
const distPath = resolve('dist');

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(
  helmet({
    contentSecurityPolicy: contentSecurityPolicy(),
    crossOriginResourcePolicy: { policy: 'same-origin' },
  }),
);
app.use('/api/csp-report', cspReportRouter);
useBodyParsers(app);

app.get('/api/health', async (_request, response) => {
  try {
    await query('select 1');
    response.json({ database: 'connected', status: 'ok' });
  } catch (error) {
    console.error('Health check database error:', error);
    response.status(503).json({ database: 'unavailable', status: 'error' });
  }
});

// Painéis por usuário: bloqueia as rotas de dados dos sistemas não liberados.
app.use(createSystemAccess());
app.use('/api/auth', authRouter);
app.use('/api/auth/saml', samlRouter);
app.use('/api/admin-users', adminUsersRouter);
app.use('/api/data', dataRouter);
app.use('/api/storage-readings', storageReadingsRouter);
app.use(['/api/mgi', '/api/totvs'], mgiRouter);
app.use('/api/kartado-eco', ecoRouter);
app.use('/api/tickets', ticketsRouter);
app.use('/api/kartado-tickets', kartadoTicketsRouter);
app.use('/api/storage-import', (request, response, next) => {
  request.url = '/storage';
  importsRouter(request, response, next);
});
app.use('/api/pw-users-import', (request, response, next) => {
  request.url = '/pw-users';
  importsRouter(request, response, next);
});
app.use('/api/e365-import', (request, response, next) => {
  request.url = '/e365';
  importsRouter(request, response, next);
});
app.use('/api/v1/kartado', requireUser, kartadoRouter);
app.use('/api/kartado-audit', auditRouter);
app.use('/api/kartado-inventory', inventoryRouter);
app.use('/api/kartado-reporting-details', reportingDetailsRouter);
app.use('/api/kartado-reporting-map', reportingMapRouter);
app.use('/api/propeller', propellerRouter);
auditWorker.start();
persistentInventory.start();
mapWorker.start();
propellerStore.start();

if (existsSync(distPath)) {
  app.use(express.static(distPath, { index: false }));
  app.use((_request, response) => response.sendFile(resolve(distPath, 'index.html')));
}

app.use(httpErrorHandler);

app.listen(port, '0.0.0.0', () => {
  console.log(`Servidor iniciado na porta ${port}.`);
});
