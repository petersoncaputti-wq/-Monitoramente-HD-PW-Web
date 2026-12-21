// Exercita o roteador real sem rede externa. Conta os comandos SQL enviados ao warehouse.
import assert from 'node:assert/strict';
import express from 'express';
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
delete process.env.KARTADO_DBX_CREDENTIALS_DIR;
delete process.env.KARTADO_USERNAME;
delete process.env.KARTADO_PAGED_REPORTINGS;
process.env.KARTADO_CACHE_TTL_MS = '600000';
process.env.KARTADO_DBX_CREDENTIALS = JSON.stringify(
  [id, other].map((uuid, i) => ({
    name: 'Company ' + i,
    host: 'test.cloud.databricks.com',
    http_path: '/sql/1.0/warehouses/abc' + i,
    client_id: 'test',
    secret: 'fake',
    company_id: [uuid],
  })),
);
const { kartadoRouter } = await import('../server/routes/kartado.mjs');
const realFetch = globalThis.fetch;
let calls = 0;
let fail = false;
const statements = [];
const uuid = (n) => 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(n).padStart(12, '0');

globalThis.fetch = async (url, options) => {
  if (url.endsWith('/token')) return Response.json({ access_token: 'token' });
  const { statement, warehouse_id } = JSON.parse(options.body);
  const second = warehouse_id === 'abc1';
  let records = [];
  if (statement.includes('silver.unidades')) records = [{ uuid: second ? other : id, nome: second ? 'B' : 'A' }];
  else {
    calls++;
    if (statement.includes('AS ativos') && statement.includes('AS monitoracao')) {
      records = [{ ativos: 7, monitoracao: 11, todos: 20, dias: '[]' }];
    }
    if (statement.includes('WITH health_usage')) {
      assert.doesNotMatch(statement, /name_service_order|image_count|LIMIT 100/i);
      records = fail ? [] : [{ uuid: null, total: 0, monitoracao: 11, todos: 20, dias: '[]', fotos: 14, com_foto: 10 }];
    }
    if (statement.includes('FROM filtered')) {
      const params = Object.fromEntries(JSON.parse(options.body).parameters.map((p) => [p.name, p.value]));
      statements.push({ statement, params });
      if (statement.includes('GROUPING SETS')) {
        const total = second ? 0 : params.term ? 1 : 120;
        if (total)
          records = [
            { dimension: 'status', valor: 'Em Execução', n: total, unexecuted: total - 1, late: total > 1 ? 2 : 0 },
            { dimension: 'section', valor: 'Norte', n: total, unexecuted: total - 1, late: 0 },
            ...(statement.includes('(mes)')
              ? [{ dimension: 'month', valor: '2026-01-01', n: total, unexecuted: 0, late: 0 }]
              : []),
            { dimension: 'origin', valor: null, n: total, unexecuted: total - 1, late: 0 },
            { dimension: 'origin', valor: 'Ouvidoria', n: 1, unexecuted: 0, late: 0 },
          ];
      } else if (!second) {
        const offset = params.cursor ? 100 : 0;
        records = Array.from({ length: params.term ? 1 : offset ? 20 : 101 }, (_, i) => ({
          uuid: uuid(i + offset),
          numero: String(i + offset),
          situacao: 'Em Execução',
          trecho: 'Norte',
          classe: 'Teste',
          natureza: '90',
          rodovia: 'BR',
          origem: null,
          vencimento: null,
        }));
      }
    }
    if (statement.includes('day_key')) {
      if (fail) return Response.json({}, { status: 500 });
      records = [
        { kind: 'created', day_key: '2026-11-01', n: second ? '5' : '2' },
        { kind: 'created', day_key: null, n: '1' },
        { kind: 'executed', day_key: '2026-12-01', n: '1' },
      ];
    }
  }
  const columns = Object.keys(records[0] || {}).map((name) => ({ name }));
  return Response.json({
    status: { state: 'SUCCEEDED' },
    manifest: { schema: { columns } },
    result: { data_array: records.map((row) => Object.values(row)) },
  });
};
const app = express();
app.use(express.json(), kartadoRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
async function post(path, options = {}, status = 200) {
  const res = await realFetch('http://127.0.0.1:' + server.address().port + '/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ companyUuid: id, ...options }),
  });
  assert.equal(res.status, status);
  return res.json();
}
try {
  const summary = { summaryOnly: true, cardsOnly: true };
  const [card] = await Promise.all([post('dashboard', summary), post('dashboard', summary)]);
  assert.equal(card.dashboard.databricks, true);

  assert.equal(card.dashboard.summary.ativosTotal, 7);
  assert.equal(card.dashboard.summary.inventarioRegistrosTotal, 9);
  assert.equal(card.dashboard.summary.saudeScore, null);
  assert.equal(calls, 4);
  const full = await post('dashboard');
  assert.equal(calls, 11);
  assert.equal(full.dashboard.summary.alertasTotal, card.dashboard.summary.alertasTotal);
  const open = () => Promise.all(['trends', 'dashboard', 'contratos', 'rdo'].map((path) => post(path)));
  const [a, b] = await Promise.all([open(), open()]);
  assert.deepEqual(a[0], b[0]);
  assert.equal(a[0].total, 3);
  assert.equal(a[0].items[2].weight, 1);
  assert.equal(calls, 22);
  await open();
  assert.equal(calls, 22);
  assert.equal((await post('trends', { companyUuid: other })).total, 6);
  assert.equal(calls, 23);
  await post('rdo', { month: '2000-01' });
  assert.equal(calls, 27);
  await post('dashboard', { ...summary, force: true });
  await open();
  assert.equal(calls, 49);
  fail = true;
  await post('trends', { force: true }, 502);
  fail = false;
  assert.equal((await post('trends')).total, 3);
  assert.equal(calls, 51);
  const browse = 'reportings/query';
  assert.equal(card.dashboard.pagedReportings, true);
  const [initial, duplicate] = await Promise.all([post(browse), post(browse)]);
  assert.deepEqual(initial, duplicate);
  assert.equal(statements.length, 2);
  assert.equal(initial.items.length, 100);
  assert.equal(initial.next, uuid(99));
  assert.deepEqual(initial.counts, {
    total: 120,
    pending: 119,
    completed: 0,
    overdue: 2,
    other: 1,
    north: 120,
    south: 0,
  });
  assert.deepEqual(initial.options.origem, ['Não informada', 'Ouvidoria']);
  const following = await post(browse, { cursor: initial.next });
  assert.equal(following.items.length, 20);
  assert.equal(following.items[0].uuid, uuid(100));
  assert.equal(following.next, null);
  assert.equal(statements.length, 3);
  assert.equal(statements.at(-1).params.cursor, initial.next);
  await post(browse, { cursor: initial.next });
  assert.equal(statements.length, 3);
  const filters = {
    search: "Árvore ' 100%",
    from: '2026-01-01',
    to: '2026-01-02',
    section: 'Norte',
    origin: 'Não informada',
    classFilter: 'Teste',
    status: 'Em Execução',
    nature: '90',
    road: 'BR',
  };
  const filtered = await post(browse, { filters });
  assert.equal(filtered.total, 120);
  assert.equal(filtered.counts.total, 1);
  assert.equal(statements.length, 5);
  for (const { statement, params } of statements.slice(-2)) {
    assert.equal(params.term, "arvore ' 100%");
    assert.equal(params.startDay, filters.from);
    assert.equal(params.endDay, filters.to);
    assert.equal(params.origin, filters.origin);
    assert.match(statement, /<> '2'/);
    assert.match(statement, /lower\(origem\)/);
    assert.match(statement, /from_json\(:natureNames/);
    assert.doesNotMatch(statement, /arvore|OFFSET|silver.imagens/i);
  }
  await post(browse, { filters: { from: '2026-02-30' } }, 400);
  await post(browse, { cursor: 'invalid' }, 400);
  await post(browse, { filters: { road: [] } }, 400);
  assert.equal(statements.length, 5);
  assert.equal((await post(browse, { companyUuid: other })).total, 0);
  await post(browse, { force: true });
  await post(browse, { cursor: initial.next });
  assert.equal(statements.length, 10);
  const inventory = await post(browse, { kind: 'inventory' });
  assert.equal(statements.length, 12);
  assert.equal(inventory.months[0].weight, inventory.total);
  for (const { statement } of statements.slice(-2)) assert.match(statement, /<> '90'/);
  await post(browse, { kind: 'unknown' }, 400);
  const beforeOverview = calls;
  const overview = await post('dashboard', { overviewOnly: true });
  assert.equal(overview.dashboard.summary.ativosTotal, 7);
  assert.equal(overview.dashboard.summary.alertasTotal, card.dashboard.summary.alertasTotal);
  await post('dashboard', { overviewOnly: true });
  assert.equal(calls - beforeOverview, 2);
  const beforeHealth = calls;
  await post('health', { force: true });
  assert.equal(calls - beforeHealth, 5);
  const metrics = await post('health', { compact: true });
  assert.equal(metrics.dashboard.summary.apontamentosTotal, 11);
  assert.equal(metrics.dashboard.summary.pctFotosHistorico, 50);
  assert.equal(metrics.dashboard.photos15d.totalPhotos, 14);
  await post('health', { compact: true });
  assert.equal(calls - beforeHealth, 6);
  fail = true;
  await post('health', { compact: true, force: true });
  assert.equal(calls - beforeHealth, 12);
  fail = false;
  await post('health', { compact: true });
  assert.equal(calls - beforeHealth, 13);
  process.env.KARTADO_PAGED_REPORTINGS = 'false';
  assert.equal((await post('dashboard', summary)).dashboard.pagedReportings, false);
  await post(browse, {}, 404);
  console.log('Kartado: cartões, detalhes, cache isolado, concorrência, atualização e recuperação OK.');
} finally {
  globalThis.fetch = realFetch;
  server.close();
}
