import assert from 'node:assert/strict';

import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const vite = await createServer({
  configFile: false,
  envFile: false,
  plugins: [react()],
  resolve: { alias: { '@': resolve('src') } },
  server: { middlewareMode: true, watch: null, hmr: false },
  appType: 'custom',
});
try {
  const { MgiPage, MgiIndicators } = await vite.ssrLoadModule('/src/pages/MgiPage.tsx');
  const { LEGACY_DASHBOARD_ROUTES, getDashboardTab } = await vite.ssrLoadModule('/src/pages/dashboardRoutes.ts');
  for (const old of ['/totvs', '/totvs/chamados']) assert.equal(getDashboardTab(LEGACY_DASHBOARD_ROUTES[old]), 'mgi');
  const admin = renderToStaticMarkup(React.createElement(MgiPage, { canManage: true }));
  assert.match(admin, /Limpar dados MGI/);
  assert.doesNotMatch(admin, /totvs/i);
  const data = {
    reportPeriod: '2026-08',
    sourceUpdatedAt: '2026-08-31T12:00:00',
    lists: {
      categories: [
        { label: 'TI - TOTVs TCOP - Acesso', count: 12 },
        { label: 'TI - MGI', count: 999 },
      ],
    },
  };
  const html = renderToStaticMarkup(React.createElement(MgiIndicators, { data }));
  assert.match(html, /Acesso/);
  assert.match(html, />12</);
  assert.doesNotMatch(html, /totvs|999/i);
} finally {
  await vite.close();
}
