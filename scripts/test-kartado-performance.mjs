// Exercita o roteador real sem rede externa. Conta os comandos SQL enviados ao warehouse.
import assert from 'node:assert/strict';
import express from 'express';
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
delete process.env.KARTADO_DBX_CREDENTIALS_DIR;
delete process.env.KARTADO_USERNAME;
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
globalThis.fetch = async (url, options) => {
  if (url.endsWith('/token')) return Response.json({ access_token: 'token' });
  const { statement, warehouse_id } = JSON.parse(options.body);
  const second = warehouse_id === 'abc1';
  let records = [];
  if (statement.includes('silver.unidades')) records = [{ uuid: second ? other : id, nome: second ? 'B' : 'A' }];
  else {
    calls++;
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
  console.log('Kartado: cartões, detalhes, cache isolado, concorrência, atualização e recuperação OK.');
} finally {
  globalThis.fetch = realFetch;
  server.close();
}
