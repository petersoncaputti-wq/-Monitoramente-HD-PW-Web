import assert from 'node:assert/strict';
import {
  buildPropellerUrl,
  collectPropeller,
  createPropellerClient,
  createPropellerStore,
  extentBounds,
  isPropellerDataUrl,
  parseBoundary,
  parseControlPoints,
  normalizeSiteName,
  siteGroup,
  siteStatus,
  statusLimits,
  summarizePropeller,
} from '../server/services/propeller.service.mjs';

// Ambiente isolado: a API Propeller é simulada; nenhuma credencial real é usada.
const BASE = 'https://propeller.test/v1';
const TOKEN = 'token-de-teste';
const NOW = new Date('2026-11-30T12:00:00Z');

// ── URL segura ────────────────────────────────────────────────────────────────
assert.equal(buildPropellerUrl(BASE, '/sites', { limit: 5, x: '' }), 'https://propeller.test/v1/sites?limit=5');
assert.throws(() => buildPropellerUrl(BASE, '.evil.com/x'));
assert.throws(() => buildPropellerUrl(BASE, '/../../outro'));
assert.equal(new URL(buildPropellerUrl(BASE, '//evil.com/x')).origin, 'https://propeller.test');

// ── Status pela cadência ──────────────────────────────────────────────────────
assert.deepEqual(statusLimits(null), { ok: 15, attention: 30 }, 'pisos');
assert.deepEqual(statusLimits(7), { ok: 15, attention: 30 }, 'voos semanais usam os pisos');
assert.deepEqual(statusLimits(20), { ok: 30, attention: 40 });
assert.deepEqual(statusLimits(200), { ok: 60, attention: 90 }, 'tetos');
const limits = statusLimits(20);
assert.equal(siteStatus({ flightDays: 0, daysSinceLast: null, limits: null }), 'empty');
assert.equal(siteStatus({ flightDays: 1, daysSinceLast: 400, limits: null }), 'single');
assert.equal(siteStatus({ flightDays: 3, daysSinceLast: 30, limits }), 'ok');
assert.equal(siteStatus({ flightDays: 3, daysSinceLast: 31, limits }), 'attention');
assert.equal(siteStatus({ flightDays: 3, daysSinceLast: 41, limits }), 'late');
assert.equal(siteStatus({ flightDays: 3, daysSinceLast: 180, limits }), 'late');
assert.equal(siteStatus({ flightDays: 3, daysSinceLast: 181, limits }), 'inactive');
assert.equal(siteStatus({ flightDays: 3, daysSinceLast: 200, limits: null }), 'single', 'campanha curta é pontual');

// ── Agrupamento por rodovia/frente ────────────────────────────────────────────
for (const [name, group] of [
  ['SP-310 km238 - 242', 'SP-310'],
  ['SP310 - km 342', 'SP-310'],
  ['SP 326 - km 373', 'SP-326'],
  ['TH-02 - SP-310 km 245 - 250', 'SP-310'],
  ['TH-40 - Dispositivo de Retorno - SP-333 km173', 'SP-333'],
  ['ADC - SP-310 km407 Sul', 'SP-310'],
  ['TH-16 - Intervenções S. J. Rio Preto', 'Intervenções (TH)'],
  ['ERM/RJ - Lote 21 (SH38) - Jazida J21', 'ERM/RJ'],
  ['ERM-RJ- LOTE 20-SH57', 'ERM/RJ'],
  ['ERM-RJ-BR116-SH50', 'ERM/RJ'],
  ['ERM/MG - Lote 01 (SH 01-02) - Ampliação', 'ERM/MG'],
  ['LOTE 19-SH54', 'ERM (sem UF)'],
  ['SH14 - parte 2', 'ERM (sem UF)'],
  ['ERM - Lote 18', 'ERM (sem UF)'],
  ['EcoRodovias - Arco metropolitano', 'Outros'],
]) {
  assert.equal(siteGroup(name), group, name);
}
assert.equal(
  normalizeSiteName('ERM/RJ - Lote 21 (SH38) - Jazida J24 "Verificar repetição"'),
  normalizeSiteName('ERM/RJ - Lote 21 (SH38) - Jazida J24* "verificar repetição"'),
);
assert.deepEqual(
  extentBounds([
    [-46.66, -23.56],
    [-46.62, -23.53],
  ]),
  { west: -46.66, south: -23.56, east: -46.62, north: -23.53 },
);
assert.equal(extentBounds([[999, 0]]), null);

// ── Coleta com API simulada ───────────────────────────────────────────────────
const calls = [];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const page = (results) => json({ pagination: { count: results.length }, results });
const survey = (id, captured, submitted, type = 'PHOTOGRAMMETRY') => ({
  id,
  name: id,
  date_captured: captured,
  date_submitted: submitted,
  survey_type: type,
});
const FILES = {
  v1: [
    { type: 'orthophoto', size_bytes: 1000 },
    { type: 'pointcloud', size_bytes: 500 },
  ],
  v2: [
    { type: 'orthophoto', size_bytes: 800 },
    { type: 'gcp', size_bytes: 10 },
    { type: 'terrain_dtm', size_bytes: 90 },
  ],
  v3: [{ type: 'orthophoto', size_bytes: 300 }],
  v4: [{ type: 'other', size_bytes: 50 }],
};
// Produtos vetoriais do v1 (contorno e GCP), servidos por links "pré-assinados" simulados.
const DATA = 'https://srv-01.data.propelleraero.com';
FILES.v1.push(
  {
    type: 'shapefile',
    format: 'geojson',
    name: 'Trimmed DSM Survey Boundary',
    size_bytes: 0,
    url: `${DATA}/b.geojson?sig=1`,
  },
  {
    type: 'shapefile',
    format: 'czml',
    name: 'Ground Control and Checkpoint Locations',
    size_bytes: 0,
    url: `${DATA}/g.czml?sig=1`,
  },
);
FILES.v2.push({
  type: 'shapefile',
  format: 'geojson',
  name: 'Survey Boundary',
  size_bytes: 0,
  url: 'https://evil.test/x.geojson',
});
const BOUNDARY = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Automatically Generated Survey Boundary' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [-49.1, -20.9],
            [-49.0, -20.9],
            [-49.0, -20.8],
            [-49.1, -20.9],
          ],
        ],
      },
    },
  ],
};
const CZML = [
  { id: 'document', version: '1.0' },
  {
    id: 'C2',
    name: 'C2',
    position: { cartographicDegrees: [-49.05, -20.85, 528.4341] },
    billboard: { image: 'data:x' },
  },
];
const downloads = [];
const fakeFetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin === DATA) {
    downloads.push({ path: url.pathname, auth: init?.headers?.Authorization });
    return new Response(JSON.stringify(url.pathname === '/b.geojson' ? BOUNDARY : CZML), { status: 200 });
  }
  calls.push({ method: init.method, path: url.pathname, auth: init.headers.Authorization });
  assert.equal(url.origin, 'https://propeller.test');
  const p = url.pathname.replace('/v1', '');
  if (p === '/organizations')
    return json({
      pagination: { has_more: false },
      results: [
        { id: 'o1', name: 'Eco' },
        { id: 'o2', name: 'Outra' },
      ],
    });
  if (p === '/industries') return page([{ id: 'i1', name: 'Civil' }]);
  if (p === '/organizations/o2/sites') return json({ errors: [{ code: 'ACCESS_DENIED', message: 'deny' }] }, 403);
  if (p === '/organizations/o1/sites')
    return page([
      {
        id: 's1',
        name: 'SP-310 km238',
        industry: { id: 'i1' },
        geographic_extent: {
          coordinates: [
            [-47, -22],
            [-46.9, -21.9],
          ],
        },
      },
      { id: 's2', name: 'SP-310 km300', industry: { id: 'i1' }, date_created: '2026-01-10T00:00:00Z' },
      { id: 's3', name: 'ERM/RJ - Jazida J24 "Adicionar descrição"' },
      { id: 's4', name: 'ERM/RJ - Jazida J24* "adicionar descricao"' },
      { id: 's5', name: 'ERM/RJ - Lote XX "DULTRA"' },
      { id: 's6', name: 'ERM/RJ - Lote XX "BR-116"' },
    ]);
  if (p === '/organizations/o1/sites/s1/surveys')
    return page([
      survey('v1', '2026-11-20T10:00:00Z', '2026-11-21T10:00:00Z'),
      survey('v2', '2026-09-01T10:00:00Z', '2026-09-01T22:00:00Z'),
      survey('v4', '2026-09-01T15:00:00Z', '2026-09-02T15:00:00Z', 'PREPROCESSED'),
    ]);
  if (p === '/organizations/o1/sites/s3/surveys')
    return page([survey('v3', '2026-11-28T10:00:00Z', '2026-11-29T10:00:00Z')]);
  if (p.endsWith('/surveys')) return page([]);
  if (p.endsWith('/workspaces')) return page([{ id: 'w' }]);
  const files = p.match(/\/surveys\/(v\d)\/files$/);
  if (files) return page(FILES[files[1]]);
  return json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
};

const client = createPropellerClient({ token: TOKEN, base: BASE, fetchImpl: fakeFetch, wait: async () => {} });
const fileCache = new Map();
const raw = await collectPropeller(client, { fileCache, now: () => NOW.getTime() });
assert.ok(
  calls.every((c) => c.method === 'GET'),
  'apenas GET',
);
assert.ok(calls.every((c) => c.auth === `Bearer ${TOKEN}`));
assert.deepEqual(raw.deniedOrganizations, [{ id: 'o2', name: 'Outra' }]);
assert.equal(raw.organizations[0].sites.length, 6);
assert.deepEqual(raw.organizations[0].sites[0].surveys[0].files, {
  count: 4,
  bytes: 1500,
  types: ['orthophoto', 'pointcloud', 'shapefile'],
});
// Cache: levantamentos antigos não são relidos; o recente (v3, enviado há 1 dia) é.
assert.deepEqual([...fileCache.keys()].sort(), ['v1', 'v2', 'v4']);
calls.length = 0;
await collectPropeller(client, { fileCache, now: () => NOW.getTime() });
assert.deepEqual(
  calls.filter((c) => c.path.endsWith('/files')).map((c) => c.path.split('/').at(-2)),
  ['v3'],
);

// ── Resumo ────────────────────────────────────────────────────────────────────
const summary = summarizePropeller(raw, NOW);
const { kpis } = summary;
assert.deepEqual(summary.deniedOrganizations, ['Outra']);
assert.equal(kpis.sitesTotal, 6);
assert.equal(kpis.sitesWithSurveys, 2);
assert.equal(kpis.sitesEmpty, 4);
assert.equal(kpis.sitesEmptyOld, 1, 's2 criado há mais de 90 dias sem voo');
assert.equal(kpis.sitesRecurring, 1);
assert.equal(kpis.sitesSingle, 1);
assert.equal(kpis.sitesOk, 1);
assert.equal(kpis.surveysTotal, 4);
assert.equal(kpis.surveysThisMonth, 2);
assert.equal(kpis.surveysPrevMonth, 0);
assert.equal(kpis.surveysPrevMonthSamePeriod, 0);
assert.equal(kpis.surveysMonthlyAvg, round(2 / 12));
assert.equal(kpis.medianSubmitHours, 24, 'voo → envio; os voos de setembro ficam fora dos 90 dias');
assert.equal(kpis.totalBytes, 1500 + 900 + 300 + 50);
assert.equal(kpis.surveysWithoutFiles, 0);
assert.deepEqual(kpis.quality12m, {
  base: 3,
  products: { orthophoto: 3, terrain_dsm: 0, terrain_dtm: 1, pointcloud: 1, gcp: 1 },
});
assert.equal(summary.monthly.length, 12);
assert.deepEqual(summary.monthly.at(-1), { month: '2026-11', surveys: 2, sites: 2 });
assert.deepEqual(summary.monthly.at(-3), { month: '2026-09', surveys: 2, sites: 1 });

const siteA = summary.sites.find((s) => s.id === 's1');
assert.equal(siteA.group, 'SP-310');
assert.equal(siteA.flightDays, 2);
assert.equal(siteA.cadenceDays, 79.8, 'v4 (01/09 15h) → v1; o intervalo v2→v4 no mesmo dia é ignorado');
assert.deepEqual(siteA.limits, { ok: 60, attention: 90 });
assert.equal(siteA.status, 'ok');
assert.equal(siteA.totalBytes, 2450);
assert.deepEqual(siteA.quality, {
  base: 2,
  products: { orthophoto: 2, terrain_dsm: 0, terrain_dtm: 1, pointcloud: 1, gcp: 1 },
});
assert.deepEqual(siteA.bounds, { west: -47, south: -22, east: -46.9, north: -21.9 });
assert.equal(siteA.history[0].submitHours, 24);
assert.equal(siteA.history[0].daysSincePrevious, 79.8);
assert.deepEqual(siteA.history[0].products, ['orthophoto', 'pointcloud']);
assert.deepEqual(siteA.history.at(-1).products, ['orthophoto', 'terrain_dtm', 'gcp']);
assert.equal(summary.sites.find((s) => s.id === 's3').status, 'single');
assert.deepEqual(
  summary.sites.map((s) => s.status),
  ['ok', 'single', 'empty', 'empty', 'empty', 'empty'],
  'ordem por gravidade',
);

// Cobertura por grupo
const sp310 = summary.groups.find((g) => g.group === 'SP-310');
assert.equal(sp310.sites, 2);
assert.equal(sp310.withSurveys, 1);
assert.equal(sp310.ok, 1);
assert.equal(sp310.surveys12m, 3);

// Cadastros a revisar: nome provisório e duplicados
const review = Object.fromEntries(summary.review.map((r) => [r.id, r.reasons]));
assert.ok(review.s3.includes('Nome provisório'));
assert.ok(review.s3.some((r) => r.startsWith('Possível duplicado')));
assert.ok(review.s4.some((r) => r.startsWith('Possível duplicado')));
assert.equal(review.s1, undefined);
assert.deepEqual(review.s5, ['Nome provisório'], 'texto entre aspas diferencia os sites');
assert.equal(kpis.reviewCount, 4);

function round(value) {
  return Math.round(value * 10) / 10;
}

// ── Repetição em 429 ──────────────────────────────────────────────────────────
let attempts = 0;
const flaky = createPropellerClient({
  token: TOKEN,
  base: BASE,
  wait: async () => {},
  fetchImpl: async () =>
    ++attempts < 3
      ? new Response('{}', { status: 429 })
      : json({ pagination: { has_more: false }, results: [{ id: 'x' }] }),
});
assert.equal((await flaky.list('/organizations', { mode: 'cursor' })).length, 1);
assert.equal(attempts, 3);

// ── Arquivos sob demanda: só site/levantamento da última coleta ───────────────
const store = createPropellerStore({
  env: { PROPELLER_TOKEN: TOKEN, PROPELLER_API_URL: BASE },
  fetchImpl: fakeFetch,
  log: {},
});
await assert.rejects(store.surveyFiles('s1', 'v1'), /não encontrado/);
await store.refresh();
const files = await store.surveyFiles('s1', 'v1');
assert.deepEqual(
  files.map((f) => [f.type, f.sizeBytes]),
  [
    ['orthophoto', 1000],
    ['pointcloud', 500],
    ['shapefile', 0],
    ['shapefile', 0],
  ],
);
assert.ok(
  files.every((f) => !('url' in f)),
  'sem links de download',
);
await assert.rejects(store.surveyFiles('s1', 'v-inexistente'), /não encontrado/);
await assert.rejects(store.surveyFiles('s9', 'v1'), /não encontrado/);

// ── Geometria: contorno do voo e pontos de controle ───────────────────────────
assert.ok(isPropellerDataUrl('https://srv-01-sa-east-1.data.propelleraero.com/x?sig=1'));
assert.ok(!isPropellerDataUrl('http://srv.data.propelleraero.com/x'), 'só https');
assert.ok(!isPropellerDataUrl('https://propelleraero.com.evil.test/x'));
assert.ok(!isPropellerDataUrl('https://evilpropelleraero.com/x'));
assert.equal(
  parseBoundary({
    type: 'FeatureCollection',
    features: [
      {
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [333120, 7394210],
              [1, 2],
              [3, 4],
              [333120, 7394210],
            ],
          ],
        },
      },
    ],
  }),
  null,
  'UTM é descartado',
);
assert.deepEqual(parseControlPoints(CZML), [{ name: 'C2', lon: -49.05, lat: -20.85, altitude: 528.434 }]);

const geometry = await store.surveyGeometry('s1', 'v1');
assert.equal(geometry.boundary.type, 'MultiPolygon');
assert.equal(geometry.boundary.coordinates[0][0].length, 4);
assert.deepEqual(geometry.controlPoints, [{ name: 'C2', lon: -49.05, lat: -20.85, altitude: 528.434 }]);
assert.equal(geometry.hasControlFile, true);
assert.ok(!JSON.stringify(geometry).includes('sig='), 'link temporário não vai ao navegador');
assert.ok(
  downloads.every((d) => !d.auth),
  'download pré-assinado não leva o token',
);
await assert.rejects(store.surveyGeometry('s1', 'v2'), /fora da Propeller/, 'link fora do domínio é recusado');
await assert.rejects(store.surveyGeometry('s9', 'v1'), /não encontrado/);
const before = downloads.length;
await store.surveyGeometry('s1', 'v1');
assert.equal(downloads.length, before, 'geometria fica em cache');

console.log('test-propeller: ok');
