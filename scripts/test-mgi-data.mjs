import assert from 'node:assert/strict';
import express from 'express';
import { createDataRouter } from '../server/routes/data.mjs';
import { normalizeMgiOpenedAt, mapMgiImports, consolidateMgiImports } from '../server/services/mgi-data.service.mjs';

assert.equal(normalizeMgiOpenedAt('2026-03-14T23:59:59'), '2026-03-14');
assert.equal(normalizeMgiOpenedAt('2024-02-29'), '2024-02-29');
for (const value of [null, '', 46000, '14/03/2026', '2026-02-29T12:00:00', '2026-13-01', 'invalid']) {
  assert.equal(normalizeMgiOpenedAt(value), null);
}
const rows = [
  {
    ticket_id: '12345',
    description: 'Atualizado',
    requester_organization: 'Ecovias Rio Minas',
    opened_at: '2026-03-14T23:59:59',
  },
  {
    ticket_id: '12345',
    description: 'Versão anterior',
    requester_organization: 'Outra',
    opened_at: '2026-03-13T12:00:00',
  },
  { ticket_id: '67890', description: 'Sem data', requester_organization: null, opened_at: null },
  { ticket_id: null, description: 'Não é chamado' },
];
const expected = [
  {
    ticket_id: '12345',
    description: 'Atualizado',
    requester_organization: 'Ecovias Rio Minas',
    opened_at: '2026-03-14',
  },
  { ticket_id: '67890', description: 'Sem data', requester_organization: '', opened_at: null },
];
assert.deepEqual(mapMgiImports(rows), expected);
assert.deepEqual(mapMgiImports([]), []);

// A newer import with a blank organization keeps the last non-empty one.
assert.deepEqual(
  mapMgiImports([
    { ticket_id: '111', description: 'Nova', requester_organization: '  ', opened_at: '2026-05-02' },
    { ticket_id: '111', description: 'Meio', requester_organization: 'Ecovias Imigrantes', opened_at: '2026-05-01' },
    { ticket_id: '111', description: 'Antiga', requester_organization: 'Mais antiga', opened_at: '2026-04-30' },
  ]),
  [{ ticket_id: '111', description: 'Nova', requester_organization: 'Ecovias Imigrantes', opened_at: '2026-05-02' }],
);

const newer = {
  kind: 'detailed',
  scope: 'mentions',
  tickets: [
    { 'Caso n.º': '111', Status: 'Fechado', Organizaçãodosolicitante: '', Organizaçãodobeneficiário: '' },
    { 'Caso n.º': '222', Status: 'Na fila', Organizaçãodosolicitante: 'Atual', Organizaçãodobeneficiário: 'Atual' },
  ],
};
const older = {
  kind: 'detailed',
  scope: 'all',
  tickets: [
    { 'Caso n.º': '111', Status: 'Pendente', Organizaçãodosolicitante: 'Antiga', Organizaçãodobeneficiário: 'Antiga' },
    { 'Caso n.º': '222', Status: 'Pendente', Organizaçãodosolicitante: 'Velha', Organizaçãodobeneficiário: 'Velha' },
  ],
};
const consolidated = consolidateMgiImports([
  { id: 2, payload: newer },
  { id: 1, payload: older },
]);
assert.equal(consolidated.payload.scope, 'all');
assert.equal(consolidated.payload.sourceCount, 2);
assert.deepEqual(consolidated.payload.tickets, [
  { 'Caso n.º': '111', Status: 'Fechado', Organizaçãodosolicitante: 'Antiga', Organizaçãodobeneficiário: 'Antiga' },
  { 'Caso n.º': '222', Status: 'Na fila', Organizaçãodosolicitante: 'Atual', Organizaçãodobeneficiário: 'Atual' },
]);
// The stored payload is not mutated by the merge.
assert.equal(newer.tickets[0].Organizaçãodosolicitante, '');
assert.equal(consolidateMgiImports([]), null);

let calls = 0,
  databaseRows = rows;
const app = express();
app.use(
  '/production-auth',
  createDataRouter({
    execute: async () => {
      throw new Error('Consulta não deve ocorrer sem sessão.');
    },
  }),
);
app.use(
  '/api/data',
  createDataRouter({
    // Substitute authentication only in this local test; production uses requireUser.
    authenticate: (req, res, next) => (req.headers.cookie === 'test-session=valid' ? next() : res.sendStatus(401)),
    execute: async (sql) => {
      calls++;
      assert.match(sql, /public\.totvs_imports/);
      assert.match(sql, /jsonb_array_elements/);
      assert.match(sql, /importacao\.imported_at desc, importacao\.id desc/);
      return { rows: databaseRows };
    },
  }),
);
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
try {
  const url = `http://127.0.0.1:${server.address().port}/api/data/mgi-imports`;
  const authUrl = `http://127.0.0.1:${server.address().port}/production-auth/mgi-imports`;
  assert.equal((await fetch(authUrl)).status, 401);
  assert.equal((await fetch(authUrl, { headers: { 'x-api-key': 'not-a-session' } })).status, 401);
  assert.equal((await fetch(url)).status, 401);
  assert.equal(calls, 0);
  const response = await fetch(url, { headers: { Cookie: 'test-session=valid' } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  const legacy = await fetch(url.replace('/mgi-imports', '/totvs-imports'), {
    headers: { Cookie: 'test-session=valid' },
  });
  assert.deepEqual(await legacy.json(), expected);
  databaseRows = [];
  assert.deepEqual(await (await fetch(url, { headers: { Cookie: 'test-session=valid' } })).json(), []);
  console.log(
    'OK: endpoint, autenticação substituída em teste, formato, datas, duplicatas, dados ausentes e retorno vazio; banco simulado.',
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
}
