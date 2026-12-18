// Testes sem rede da fonte Databricks do Kartado: somente leitura, fuso, status,
// isolamento por unidade, foto (só a própria API) e páginas do mapa.
import assert from 'node:assert/strict';
import {
  assertReadOnly,
  reportingRow,
  reportingStatus,
  reportingStatusGroup,
  toBrt,
} from '../server/services/kartado-databricks.service.mjs';
import { createDatabricksDetailClient } from '../server/services/kartado-reporting-detail.service.mjs';
import { createDatabricksMapClient } from '../server/services/kartado-reporting-map.service.mjs';
import { clearLabelsCache, codeFor, getLabels, label } from '../server/services/kartado-labels.service.mjs';

const COMPANY = '17fd72c9-5d83-4345-a61a-f30875d61218';
const OTHER = '5ebbd017-934a-4945-a9db-4699c3936d40';
const REPORTING = 'a520a7cf-e6c8-4aa3-b4ef-f6c555bb2c90';
const FILE = '0b7a3c52-1d2e-4f60-9a8b-1c2d3e4f5a6b';

// ── Somente leitura ──────────────────────────────────────────────────────────
assertReadOnly('SELECT 1');
assertReadOnly('WITH a AS (SELECT 1) SELECT * FROM a');
assertReadOnly("SELECT created_at_reportings, updated_at_reportings FROM t WHERE x = 'drop table'");
for (const sql of [
  'DELETE FROM t',
  'SELECT 1; DROP TABLE t',
  'INSERT INTO t VALUES (1)',
  'SELECT * FROM t WHERE 1=1 UNION SELECT * FROM x; UPDATE t SET a=1',
])
  assert.throws(
    () => assertReadOnly(sql),
    (e) => /somente leitura/.test(e.message),
  );

// ── Fuso: UTC → Brasília ─────────────────────────────────────────────────────
// Caso do documento da Kartado: 2026-10-08 02:57 UTC = 2026-10-07 23:57 em Brasília.
assert.equal(toBrt('2026-10-08T02:57:00.000Z'), '2026-10-07T23:57:00.000-03:00');
assert.equal(toBrt(null), null);
assert.equal(toBrt('inválido'), null);

// ── Status pela execução ─────────────────────────────────────────────────────
const base = {
  uuid_reportings: REPORTING,
  found_at_reportings: '2026-10-08T02:57:00.000Z',
  image_count: '2',
  km_reportings: '12.5',
};
assert.equal(reportingRow({ ...base, executed_at_reportings: '2026-10-09T10:00:00Z' }).status, 'Executado');
const pending = reportingRow({ ...base, executed_at_reportings: null });
assert.equal(pending.status, 'Pendente');
assert.equal(pending.foundAt.slice(0, 10), '2026-10-07');
// Status real (name_service_order) vence a data de execução — caso Das Gerais.
assert.equal(
  reportingRow({ ...base, name_service_order: 'Executado', executed_at_reportings: null }).status,
  'Executado',
);
assert.equal(
  reportingRow({ ...base, name_service_order: 'Justificado', executed_at_reportings: '2026-10-09T10:00:00Z' }).status,
  'Justificado',
);
assert.equal(reportingStatus('  ', null), 'Pendente');
assert.deepEqual(
  [
    'Executado',
    'Justificado (Indevido)',
    'Em Execução',
    'Em Análise',
    'Execução provisória',
    'Identificado',
    'Programado',
    'Cancelado',
    'Recusado',
  ].map(reportingStatusGroup),
  ['completed', 'completed', 'progress', 'progress', 'progress', 'pending', 'pending', 'other', 'other'],
);
assert.equal(pending.imageCount, 2);
assert.equal(pending.km, 12.5);

// ── Nomes dos códigos (dicionário da API) ────────────────────────────────────
const TYPE = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const labels = {
  direction: new Map([['2', 'Leste']]),
  lane: new Map([['15', 'Acostamento']]),
  lot: new Map([['0', 'Lote 34']]),
  occurrenceKind: new Map([
    ['90', 'Monitoração'],
    ['3', 'Pavimento Flexível'],
  ]),
  origin: new Map([['7', 'Ouvidoria']]),
  forms: new Map([
    [
      TYPE,
      {
        fields: [
          {
            apiName: 'tipoRodovia',
            displayName: 'Tipo de Rodovia',
            selectOptions: { options: [{ name: 'Marginal (MAR)', value: '2' }] },
          },
        ],
      },
    ],
  ]),
};
const named = reportingRow(
  { ...base, direction_reportings: '2', lane_reportings: '99', occurrence_kind_occurrence: '3', origem: '7' },
  labels,
);
assert.deepEqual(
  [named.direction, named.lane, named.natureza, named.occurrenceKind, named.origin],
  ['Leste', '99', 'Pavimento Flexível', '3', 'Ouvidoria'],
  'código sem nome continua aparecendo; occurrenceKind segue como código para os filtros',
);
assert.equal(reportingRow({ ...base, direction_reportings: '2' }).direction, '2', 'sem dicionário mostra o código');
assert.equal(codeFor(labels.origin, 'ouvidoria'), '7');
assert.equal(codeFor(labels.origin, '7'), '7');
assert.equal(codeFor(labels.origin, 'Outra'), 'Outra');
assert.equal(label(labels.lane, null), null);

// getLabels: cache, falha sem derrubar e tempo limite.
const fakeApi =
  (calls, { fail = false, delayMs = 0 } = {}) =>
  async (path, params) => {
    calls.push(path);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (fail) throw { httpStatus: 500 };
    if (path === '/Company/')
      return {
        data: [
          {
            id: params.uuid,
            attributes: {
              customOptions: {
                reporting: {
                  fields: { direction: { selectOptions: { options: [{ name: 'Norte', value: '0' }] } } },
                },
              },
            },
          },
        ],
      };
    return {
      meta: { pagination: { count: params.page === '1' ? 150 : 150 } },
      data: [
        {
          id: params.page === '1' ? TYPE : OTHER,
          attributes: {
            formFields: {
              fields: [{ apiName: 'origem', selectOptions: { options: [{ name: 'Ouvidoria', value: '7' }] } }],
            },
          },
        },
      ],
    };
  };
const apiEnv = { KARTADO_USERNAME: 'u', KARTADO_PASSWORD: 'p' };
clearLabelsCache();
let calls = [];
const dict = await getLabels(COMPANY, { env: apiEnv, read: fakeApi(calls) });
assert.equal(dict.direction.get('0'), 'Norte');
assert.equal(dict.origin.get('7'), 'Ouvidoria');
assert.ok(dict.forms.has(TYPE) && dict.forms.has(OTHER), 'lê todas as páginas de tipos');
assert.equal(calls.length, 3);
await getLabels(COMPANY, { env: apiEnv, read: fakeApi(calls) });
assert.equal(calls.length, 3, 'segunda chamada usa o cache');
clearLabelsCache();
assert.equal((await getLabels(COMPANY, { env: apiEnv, read: fakeApi([], { fail: true }) })).direction.size, 0);
clearLabelsCache();
assert.equal((await getLabels(COMPANY, { env: {}, read: fakeApi((calls = [])) })).direction.size, 0);
assert.equal(calls.length, 0, 'sem a conta da API não chama nada');
clearLabelsCache();
const slow = await getLabels(COMPANY, { env: apiEnv, read: fakeApi([], { delayMs: 200 }), waitMs: 20 });
assert.equal(slow.direction.size, 0, 'API lenta não segura a tela');
await new Promise((r) => setTimeout(r, 300));
assert.equal((await getLabels(COMPANY, { env: apiEnv, read: fakeApi([]) })).direction.get('0'), 'Norte');
clearLabelsCache();

// ── Ficha: isolamento por unidade ────────────────────────────────────────────
const row = {
  uuid_reportings: REPORTING,
  number_reportings: '100-1',
  company_id_reportings: COMPANY,
  occurrence_kind_occurrence: '90',
  uuid_occurrence: TYPE.toUpperCase(),
  direction_reportings: '2',
  lot_reportings: '0',
  form_data_reportings: '{"origem":"10","observacaoGeral":"ok","vazio":"","tipo_rodovia":"2","nome_placa":"R-1"}',
  latitude_reportings: '-20.3',
  longitude_reportings: '-40.4',
  executed_at_reportings: null,
};
const fakeRun = (rows) => async (_company, sql) => {
  if (sql.includes('silver.unidades')) return [{ nome: 'Ecovias Capixaba' }];
  if (sql.includes('reportings_approval_transitions'))
    return [{ de: 'Criado', para: 'Aprovado', transition_date: '2026-10-08T02:57:00.000Z' }];
  if (sql.includes('rdo_reporting_relationship'))
    return [{ uuid: FILE, number: 'ECC-RDO-1', date: '07-10-2026', firm: 'Equipe 1', approval_step: 'Criado' }];
  if (sql.includes('COUNT(*) AS total')) return [{ total: '3' }];
  if (sql.includes('FROM production.silver.imagens i')) return rows.photo;
  if (sql.includes('FROM production.silver.imagens')) return rows.files;
  return rows.record;
};
const env = { KARTADO_USERNAME: 'u', KARTADO_PASSWORD: 'p', KARTADO_API_URL: 'https://api.kartado.com.br' };
const detail = createDatabricksDetailClient({
  run: fakeRun({ record: [row], files: [] }),
  env,
  labelsFor: async () => labels,
});
const ficha = await detail.get(COMPANY, REPORTING);
assert.equal(ficha.natureza, 'Monitoração');
assert.equal(ficha.localizacao.sentido, 'Leste');
assert.equal(ficha.localizacao.lote, 'Lote 34');
const tipo = ficha.campos.find((c) => c.key === 'tipo_rodovia');
assert.deepEqual(
  [tipo.label, tipo.value],
  ['Tipo de Rodovia', 'Marginal (MAR)'],
  'formulário em snake_case usa o cadastro',
);
assert.equal(ficha.status, 'Pendente');
assert.deepEqual(ficha.historicoAprovacao, [{ de: 'Criado', para: 'Aprovado', data: '2026-10-07T23:57:00.000-03:00' }]);
assert.equal(ficha.rdos[0].data, '2026-10-07', 'data do RDO dd-MM-yyyy → ISO');
assert.deepEqual(ficha.localizacao.coordinates, [-40.4, -20.3]);
assert.deepEqual(
  ficha.campos.map((c) => c.label),
  ['Tipo de Rodovia', 'origem', 'observacao Geral', 'nome placa'],
);
assert.equal(ficha.totalArquivos, 3);
await assert.rejects(
  () => detail.get(OTHER, REPORTING),
  (e) => e.status === 404,
);
await assert.rejects(
  () => detail.get('x', REPORTING),
  (e) => e.status === 400,
);
// Sem a conta da API: a ficha avisa e os arquivos vêm sem link.
const noApi = createDatabricksDetailClient({
  run: fakeRun({ record: [row], files: [{ uuid: FILE, kind: '{"isShared": true}', datetime: null, total: '1' }] }),
  env: {},
});
assert.equal((await noApi.get(COMPANY, REPORTING)).localizacao.sentido, '2', 'sem a API mostra o código');
assert.ok((await noApi.get(COMPANY, REPORTING)).avisos.some((a) => /fotos/.test(a)));
const noApiFiles = await noApi.files(COMPANY, REPORTING, 1);
assert.equal(noApiFiles.arquivos[0].url, null);
assert.equal(noApiFiles.arquivos[0].tipo, null);

// ── Foto: só segue a própria API, para o arquivo pedido, e só devolve HTTPS ──
const photoClient = (link, location = 'https://bucket.s3.amazonaws.com/x?X-Amz-Signature=1', status = 302) => {
  const calls = [];
  const client = createDatabricksDetailClient({
    run: fakeRun({ record: [row], files: [], photo: link ? [{ link }] : [] }),
    env,
    labelsFor: async () => labels,
    fetchImpl: async (url, options) => {
      calls.push({ url, auth: options.headers.Authorization, redirect: options.redirect });
      return { status, headers: new Map([['location', location]]) };
    },
  });
  return { client, calls };
};
const good = photoClient(`https://api.kartado.com.br/ReportingFile/${FILE}/RedirectToS3/?company=${COMPANY}`);
assert.equal(await good.client.photo(COMPANY, REPORTING, FILE), 'https://bucket.s3.amazonaws.com/x?X-Amz-Signature=1');
assert.equal(good.calls[0].redirect, 'manual');
assert.match(good.calls[0].auth, /^Basic /);
for (const link of [
  `https://evil.example/ReportingFile/${FILE}/RedirectToS3/`, // outro host
  `https://api.kartado.com.br/ReportingFile/${REPORTING}/RedirectToS3/`, // outro arquivo
  null, // foto de outro apontamento/unidade
]) {
  const bad = photoClient(link);
  await assert.rejects(
    () => bad.client.photo(COMPANY, REPORTING, FILE),
    (e) => e.status === 404,
  );
  assert.equal(bad.calls.length, 0, 'não pode enviar a conta da API para fora da Kartado');
}
const httpTarget = photoClient(`https://api.kartado.com.br/ReportingFile/${FILE}/RedirectToS3/`, 'http://inseguro/x');
await assert.rejects(() => httpTarget.client.photo(COMPANY, REPORTING, FILE), /não liberou/);

// ── Mapa: status, coordenadas, unidade e páginas ─────────────────────────────

const mapRows = [
  {
    uuid_reportings: REPORTING,
    company_id_reportings: COMPANY,
    dia: '2026-06-10',
    name_occurrence: 'Classe A',
    name_service_order: null,
    executed_at_reportings: '2026-06-12T10:00:00Z',
    longitude_reportings: '-41.0',
    latitude_reportings: '-20.8',
    total: '12001',
  },
  {
    uuid_reportings: FILE,
    company_id_reportings: COMPANY,
    dia: '2026-06-11',
    name_occurrence: null,
    name_service_order: null,
    executed_at_reportings: null,
    longitude_reportings: '0',
    latitude_reportings: '0',
    total: '12001',
  },
];
const sqls = [];
const map = createDatabricksMapClient({
  pageSize: 5000,
  run: async (_c, sql, _params, options) => {
    sqls.push({ sql, timeoutMs: options?.timeoutMs });
    return sql.includes('COUNT(*) AS total') ? [{ total: '12001' }] : mapRows;
  },
});
// 1ª página: traz o total e o número de páginas.
const first = await map.page({ company: COMPANY, from: '', to: '', period: 'all', page: '1' }, { maxPage: 100 });
assert.equal(first.total, 12001);
assert.equal(first.paginas, 3);
assert.equal(sqls.length, 2);
assert.ok(
  sqls.every((q) => q.timeoutMs === 120_000),
  'a coleta espera o warehouse até 2 min',
);
// Demais páginas: só as linhas, sem recontar.
sqls.length = 0;
const page = await map.page({ company: COMPANY, from: '', to: '', period: 'all', page: '3' }, { maxPage: 100 });
assert.equal(sqls.length, 1);
assert.equal(page.total, null);
const lastSql = sqls[0].sql;
assert.match(lastSql, /LIMIT 5000 OFFSET 10000/);
assert.match(lastSql, /occurrence_kind_occurrence = '90'/);
assert.deepEqual(
  page.items.map((i) => [i.status, i.classe, i.coordinates]),
  [
    ['Executado', 'Classe A', [-41, -20.8]],
    ['Pendente', 'Classe não identificada', null],
  ],
);
const leaking = createDatabricksMapClient({ run: async () => [{ ...mapRows[0], company_id_reportings: OTHER }] });
await assert.rejects(
  () => leaking.page({ company: COMPANY, from: '', to: '', period: 'all', page: '1' }),
  /outra unidade/,
);

console.log(
  'Databricks Kartado: somente leitura, fuso de Brasília, status do serviço (name_service_order), nomes dos códigos, ficha isolada por unidade, foto restrita à API e mapa paginado OK.',
);
