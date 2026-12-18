import assert from 'node:assert/strict';
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const cred = {
  name: 'test',
  host: 'test.cloud.databricks.com',
  http_path: '/sql/1.0/warehouses/abc',
  client_id: 'test',
  secret: 'test',
  company_id: [id],
};
delete process.env.KARTADO_DBX_CREDENTIALS_DIR;
let count = 0;
async function setup(data) {
  process.env.KARTADO_DBX_CREDENTIALS = typeof data === 'string' ? data : JSON.stringify(data);
  return import('../server/services/kartado-databricks.service.mjs?test=' + count++);
}
let units = [[id, 'Test']];
let auth = 0,
  reads = 0,
  checks = 0;
let refuse = false;
globalThis.fetch = async (url, options) => {
  if (url.endsWith('/token')) return Response.json({ access_token: 'token' + ++auth });
  const sql = JSON.parse(options.body).statement;
  const check = sql.includes('silver.unidades');
  if (check) checks++;
  else {
    reads++;
    if (refuse) return new Response(null, { status: 401 });
  }
  return Response.json({
    status: { state: 'SUCCEEDED' },
    manifest: { schema: { columns: [{ name: 'uuid' }, { name: 'nome' }] } },
    result: { data_array: check ? units : [] },
  });
};
const sql = 'SELECT 1 FROM production.silver.apontamentos';
for (const bad of [
  '{',
  [],
  [cred, cred],
  { ...cred, secret: ' ' },
  { ...cred, expiration_date: 'bad' },
  { ...cred, expiration_date: '2000-01-01' },
]) {
  const db = await setup(bad);
  assert.equal(db.hasCredential(id), false);
  await assert.rejects(db.query(id, sql), { httpStatus: 503, expose: true });
  await assert.rejects(db.listCompanies(), { httpStatus: 503 });
}
assert.equal(auth, 0);
for (units of [
  [],
  [[other, 'Other']],
  [
    [id, 'Test'],
    [other, 'Other'],
  ],
]) {
  const db = await setup(cred);
  await assert.rejects(db.query(id, sql), { httpStatus: 503 });
  await assert.rejects(db.listCompanies(), { httpStatus: 503 });
}
assert.equal(reads, 0);
units = [[id, 'Test']];
const db = await setup([null, cred, { ...cred, company_id: [other] }]);
checks = 0;
await Promise.all([db.query(id, sql), db.query(id, sql)]);
assert.equal(checks, 1);
assert.deepEqual(
  (await db.listCompanies()).map((c) => c.uuid),
  [id],
);
assert.equal(reads, 2);
refuse = true;
units = [[other, 'Other']];
await assert.rejects(db.query(id, sql), { httpStatus: 503 });
assert.equal(reads, 3);
const active = await setup({ ...cred, expiration_date: new Date(Date.now() + 60000).toISOString() });
refuse = false;
units = [[id, 'Test']];
await active.query(id, sql);
await active.cachedUnit(id, 'unit', async () => 42);
const now = Date.now;
try {
  Date.now = () => now() + 120000;
  assert.equal(active.hasCredential(id), false);
  await assert.rejects(
    active.cachedUnit(id, 'unit', async () => 43),
    { httpStatus: 503 },
  );
  await assert.rejects(active.query(id, sql), { httpStatus: 503 });
} finally {
  Date.now = now;
}
console.log('Databricks credential validation OK');
