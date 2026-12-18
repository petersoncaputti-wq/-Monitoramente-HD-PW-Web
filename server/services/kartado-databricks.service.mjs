/**
 * Kartado via Databricks — fonte dos painéis Kartado.
 *
 * Cada concessão tem um service principal próprio (JSON entregue pela Kartado),
 * e a segurança por linha do Databricks só devolve as linhas daquela concessão.
 * Credenciais:
 *   - KARTADO_DBX_CREDENTIALS_DIR: pasta com um JSON por concessão (desenvolvimento);
 *   - KARTADO_DBX_CREDENTIALS: array JSON com o conteúdo dos arquivos (App Service).
 *
 * Segurança: só instruções de leitura; filtros sempre como parâmetro nomeado;
 * nunca registrar client_id, secret ou token (no log só a concessão).
 *
 * As funções devolvem os mesmos formatos de kartado.service.mjs (API REST),
 * para que kartado-analytics.service.mjs e o frontend continuem iguais.
 * Datas: o Databricks guarda em UTC; aqui tudo vira horário de Brasília.
 */

import { createBoundedCache } from './bounded-cache.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { summarizeJobs, jobError } from './kartado.service.mjs';
import { getLabels, label, codeFor } from './kartado-labels.service.mjs';

const T = 'production';
const TZ = 'America/Sao_Paulo';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATEMENT_TIMEOUT_MS = 45_000;
const CONCURRENCY = 8; // o warehouse (serverless, 1 a 3 clusters) é compartilhado pela Kartado
const ACTIVITY_DAYS = 30;

// ── Credenciais ──────────────────────────────────────────────────────────────
function validCredential(c) {
  return (
    c &&
    [c.name, c.client_id, c.secret, c.host, c.http_path].every((v) => typeof v === 'string' && v.trim()) &&
    (c.expiration_date === undefined ||
      (typeof c.expiration_date === 'string' && Number.isFinite(Date.parse(c.expiration_date)))) &&
    /^[a-z0-9.-]+\.cloud\.databricks\.com$/i.test(c.host || '') &&
    /\/warehouses\/[0-9a-fA-F]+$/.test(c.http_path || '') &&
    Array.isArray(c.company_id) &&
    c.company_id.length === 1 &&
    typeof c.company_id[0] === 'string' &&
    UUID.test(c.company_id[0] || '')
  );
}

let _credentials = null;
export function loadCredentials(env = process.env) {
  if (env === process.env && _credentials) return _credentials;
  const list = [];
  // Erros do parser podem conter fragmentos do segredo.
  function read(source) {
    try {
      const parsed = JSON.parse(source());
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) list.push(item);
    } catch {
      console.warn('[Databricks] JSON de credenciais ilegível ou inválido.');
    }
  }
  if (env.KARTADO_DBX_CREDENTIALS) read(() => env.KARTADO_DBX_CREDENTIALS);
  const dir = env.KARTADO_DBX_CREDENTIALS_DIR;
  if (dir) {
    try {
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')))
        read(() => readFileSync(join(dir, file), 'utf8'));
    } catch {
      console.warn('[Databricks] Diretório de credenciais indisponível.');
    }
  }
  const seen = new Set();
  const map = new Map();
  for (const c of list) {
    if (!validCredential(c)) {
      console.warn('[Databricks] Campos inválidos na credencial.');
      continue;
    }
    const uuid = c.company_id[0].toLowerCase();
    if (seen.has(uuid)) {
      map.delete(uuid);
      console.warn('[Databricks] Unidade bloqueada por credenciais duplicadas:', uuid);
      continue;
    }
    seen.add(uuid);
    map.set(uuid, {
      name: c.name,
      companyUuid: c.company_id[0].toLowerCase(),
      host: c.host,
      warehouseId: c.http_path.split('/warehouses/')[1],
      clientId: c.client_id,
      secret: c.secret,
      expiresAt: c.expiration_date || null,
    });
  }
  if (env === process.env) _credentials = map;
  return map;
}

function unavailable(message) {
  return { httpStatus: 503, expose: true, message };
}

function expired(cred) {
  return cred.expiresAt !== null && Date.parse(cred.expiresAt) <= Date.now();
}

function configuredCredentials() {
  const map = loadCredentials();
  if (!map.size) throw unavailable('Configuração do Databricks inválida ou sem credenciais.');
  return map;
}

export function databricksConfigured(env = process.env) {
  return !!(env.KARTADO_DBX_CREDENTIALS || env.KARTADO_DBX_CREDENTIALS_DIR);
}

export function hasCredential(companyUuid) {
  const cred = loadCredentials().get(String(companyUuid || '').toLowerCase());
  return Boolean(cred && !expired(cred));
}

function credentialFor(companyUuid) {
  const cred = configuredCredentials().get(String(companyUuid || '').toLowerCase());
  if (cred && expired(cred)) throw unavailable('Credencial do Databricks vencida para esta concessão.');
  if (!cred)
    throw {
      httpStatus: 404,
      expose: true,
      message: 'Esta concessão ainda não tem credencial do Databricks.',
    };
  return cred;
}

// ── Semáforo e rede ──────────────────────────────────────────────────────────
let active = 0;
const queue = [];
async function withSlot(fn) {
  if (active >= CONCURRENCY) await new Promise((ok) => queue.push(ok));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    queue.shift()?.();
  }
}

const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

// A conexão com o workspace sofre ECONNRESET ocasional: repete erros de rede.
async function netFetch(url, options, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(35_000) });
    } catch (error) {
      if (i >= attempts)
        throw { httpStatus: 504, message: `Databricks inacessível: ${error.cause?.code || error.name}` };
      await wait(500 * i);
    }
  }
}

// ── OAuth M2M: um token por credencial, renovado 5 min antes de vencer ──────
// Cada token precisa confirmar a unidade antes de liberar consultas.
const sessions = new WeakMap();
async function sessionFor(cred) {
  credentialFor(cred.companyUuid);
  const cached = sessions.get(cred);
  if (cached && cached.expiresAt > Date.now() + 300000) return cached.pending;
  const session = { expiresAt: Infinity };
  session.pending = (async () => {
    const response = await netFetch(`https://${cred.host}/oidc/v1/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + Buffer.from(`${cred.clientId}:${cred.secret}`).toString('base64'),
      },
      body: 'grant_type=client_credentials&scope=all-apis',
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.access_token) {
      throw { httpStatus: 502, message: `OAuth Databricks falhou para ${cred.name} (${response.status})` };
    }
    session.expiresAt = Date.now() + (Number(body.expires_in) || 3600) * 1000;
    const token = body.access_token;
    const rows = await execute(
      cred,
      token,
      'SELECT DISTINCT uuid, nome FROM production.silver.unidades LIMIT 2',
      {},
      STATEMENT_TIMEOUT_MS,
    );
    if (rows.length !== 1 || rows[0].uuid?.toLowerCase() !== cred.companyUuid)
      throw unavailable('Acesso bloqueado. Não foi possível confirmar uma única unidade correspondente à concessão.');
    return { token, name: rows[0].nome || cred.name };
  })();
  sessions.set(cred, session);
  try {
    return await session.pending;
  } catch (error) {
    if (sessions.get(cred) === session) sessions.delete(cred);
    throw error;
  }
}

const READ_ONLY = /^\s*(select|with)\b/i;
const FORBIDDEN =
  /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|call|refresh|optimize|vacuum)\b/i;

export function assertReadOnly(sql) {
  if (!READ_ONLY.test(sql) || FORBIDDEN.test(sql.replace(/'[^']*'/g, "''")) || sql.includes(';'))
    throw { httpStatus: 500, message: 'Consulta Databricks recusada: somente leitura.' };
}

async function execute(cred, token, sql, params, timeoutMs) {
  credentialFor(cred.companyUuid);
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const base = `https://${cred.host}/api/2.0/sql/statements`;
  const deadline = Date.now() + timeoutMs;
  const response = await netFetch(base, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      warehouse_id: cred.warehouseId,
      statement: sql,
      parameters: Object.entries(params).map(([name, value]) => ({ name, value: String(value), type: 'STRING' })),
      wait_timeout: '30s',
      on_wait_timeout: 'CONTINUE',
      disposition: 'INLINE',
      format: 'JSON_ARRAY',
    }),
  });
  if (response.status === 401 || response.status === 403)
    throw { httpStatus: 502, authRejected: true, message: 'Databricks recusou a autenticação.' };
  let body = await response.json().catch(() => ({}));
  if (!response.ok) throw { httpStatus: 502, message: `Databricks ${response.status}: ${body.message || ''}`.trim() };
  while (['PENDING', 'RUNNING'].includes(body.status?.state) && Date.now() < deadline) {
    await wait(1500); // warehouse serverless acordando
    body = await (await netFetch(`${base}/${body.statement_id}`, { headers })).json();
  }
  if (['PENDING', 'RUNNING'].includes(body.status?.state)) {
    netFetch(`${base}/${body.statement_id}/cancel`, { method: 'POST', headers }, 1).catch(() => {});
    throw { httpStatus: 504, message: 'O Databricks não respondeu no tempo limite.' };
  }
  if (body.status?.state !== 'SUCCEEDED')
    throw {
      httpStatus: 502,
      message: `Consulta Databricks falhou: ${body.status?.error?.message?.slice(0, 300) || ''}`,
    };
  const columns = body.manifest.schema.columns.map((c) => c.name);
  // Resultado em vários blocos: segue os blocos seguintes em vez de cortar em silêncio.
  const data = [...(body.result?.data_array || [])];
  let next = body.result?.next_chunk_internal_link;
  while (next) {
    if (!/^\/api\/2\.0\/sql\/statements\/[\w-]+\/result\/chunks\/\d+$/.test(next))
      throw { httpStatus: 502, message: 'Databricks devolveu um bloco de resultado inválido.' };
    const chunk = await (await netFetch(`https://${cred.host}${next}`, { headers })).json();
    data.push(...(chunk.data_array || []));
    next = chunk.next_chunk_internal_link;
  }
  const expected = Number(body.manifest.total_row_count);
  if (Number.isFinite(expected) && data.length !== expected)
    throw { httpStatus: 502, message: `Databricks devolveu ${data.length} de ${expected} linhas.` };
  return data.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]])));
}

/** Executa um SELECT com a credencial da concessão. Valores sempre como parâmetros (:nome). */
/** `timeoutMs`: telas usam o padrão (45 s); coletas em segundo plano podem esperar mais. */
export async function query(companyUuid, sql, params = {}, { timeoutMs = STATEMENT_TIMEOUT_MS } = {}) {
  assertReadOnly(sql);
  const cred = credentialFor(companyUuid);
  return withSlot(async () => {
    // Mede só a execução, sem o tempo na fila do semáforo.
    const t0 = Date.now();
    try {
      const session = await sessionFor(cred);
      const current = sessions.get(cred);
      try {
        return await execute(cred, session.token, sql, params, timeoutMs);
      } catch (error) {
        if (!error.authRejected) throw error;
        if (sessions.get(cred) === current) sessions.delete(cred);
        const renewed = await sessionFor(cred);
        return await execute(cred, renewed.token, sql, params, timeoutMs);
      }
    } finally {
      const ms = Date.now() - t0;
      if (ms > 5000) console.log(`[Databricks] ${cred.name}: consulta lenta (${ms}ms)`);
    }
  });
}

// ── Conversões ───────────────────────────────────────────────────────────────
// Arrays chegam como texto JSON no formato JSON_ARRAY.
function parseArray(value) {
  try {
    return (Array.isArray(value) ? value : JSON.parse(value || '[]')).filter(Boolean);
  } catch {
    return [];
  }
}
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

// UTC (ISO) → ISO no horário de Brasília (UTC-3, sem horário de verão desde 2019).
export function toBrt(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() - 3 * 3_600_000).toISOString().replace('Z', '-03:00');
}

export function brtDay(offsetDays = 0) {
  return new Date(Date.now() - 3 * 3_600_000 - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
const LOCAL = (col) => `to_date(from_utc_timestamp(${col}, '${TZ}'))`;
// "Hoje" no horário de Brasília (current_date() do Databricks é UTC).
const TODAY = `to_date(from_utc_timestamp(current_timestamp(), '${TZ}'))`;
const NOT_INVENTORY = `coalesce(occurrence_kind_occurrence, '') <> '2'`;

// ── Concessões ───────────────────────────────────────────────────────────────
export async function listCompanies() {
  const creds = [...configuredCredentials().values()];
  const settled = await Promise.allSettled(creds.map(async (c) => verifiedSession(c)));
  const value = [];
  for (const [i, result] of settled.entries()) {
    const uuid = creds[i].companyUuid;
    if (result.status === 'rejected') {
      console.warn(
        '[Databricks] Unidade indisponível:',
        uuid,
        result.reason?.expose ? result.reason.message : 'Falha na valida??o.',
      );
      continue;
    }
    value.push({ id: uuid, uuid, name: result.value.name, active: true });
  }
  if (!value.length) throw settled[0].reason;
  value.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  // Começa a carregar os nomes dos códigos junto com as consultas do painel (cache de 24 h).
  for (const c of creds) getLabels(c.companyUuid).catch(() => {});
  return value;
}

// ── Status ───────────────────────────────────────────────────────────────────
// Status real do apontamento: name_service_order (Identificado, Programado, Em Execução,
// Em Análise, Executado, Justificado, Recusado, Cancelado…). A data de execução NÃO serve:
// na Das Gerais 87% dos "Executado" não têm executed_at. Só sem status cai na data.
export function reportingStatus(serviceOrder, executedAt = null) {
  const name = typeof serviceOrder === 'string' ? serviceOrder.trim() : '';
  if (name) return name;
  return executedAt ? 'Executado' : 'Pendente';
}

const plain = (value) =>
  String(value || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
/**
 * Grupo do status para indicadores: concluido (Executado, Justificado), andamento
 * (Em Execução, Em Análise, Execução provisória), pendente (Identificado, Programado)
 * e encerrado (Cancelado, Recusado). Mesmo agrupamento do mapa (statusGroup).
 */
export function reportingStatusGroup(status) {
  const key = plain(status);
  if (/^(executado|concluido|encerrado|finalizado|justificado)/.test(key)) return 'completed';
  if (/^(em execucao|em andamento|em analise|execucao provisoria)/.test(key)) return 'progress';
  if (/^(aberto|identificado|pendente|programado)/.test(key)) return 'pending';
  return 'other';
}
// Mesma regra em SQL, para contar sem trazer as linhas.
const STATUS_SQL = `coalesce(nullif(trim(name_service_order), ''),
  CASE WHEN executed_at_reportings IS NOT NULL THEN 'Executado' ELSE 'Pendente' END)`;

// ── Apontamentos ─────────────────────────────────────────────────────────────
const REPORTING_COLUMNS = `
  uuid_reportings, number_reportings, road_name_reportings, km_reportings, end_km_reportings,
  direction_reportings, lane_reportings, lot_reportings, occurrence_kind_occurrence, name_occurrence,
  name_service_order, name_approval_step, name_firm, name_subcompany, title_work_plan,
  get_json_object(form_data_reportings, '$.origem') AS origem,
  created_at_reportings, found_at_reportings, updated_at_reportings, executed_at_reportings,
  due_at_reportings, first_name_user, last_name_user, latitude_reportings, longitude_reportings`;

// Sem dicionário (API fora), sentido/faixa/origem/natureza ficam como código.
export function reportingRow(r, labels = null) {
  return {
    id: r.uuid_reportings,
    uuid: r.uuid_reportings,
    number: r.number_reportings,
    roadName: r.road_name_reportings,
    km: num(r.km_reportings),
    endKm: num(r.end_km_reportings),
    direction: label(labels?.direction, r.direction_reportings),
    lane: label(labels?.lane, r.lane_reportings),
    occurrenceKind: r.occurrence_kind_occurrence,
    natureza: label(labels?.occurrenceKind, r.occurrence_kind_occurrence),
    occurrenceType: r.name_occurrence,
    status: reportingStatus(r.name_service_order, r.executed_at_reportings),
    aprovacao: r.name_approval_step,
    equipe: r.name_firm,
    subempreiteira: r.name_subcompany || null,
    programacao: r.title_work_plan || null,
    lote: label(labels?.lot, r.lot_reportings),
    origin: label(labels?.origin, r.origem),
    createdAt: toBrt(r.created_at_reportings),
    foundAt: toBrt(r.found_at_reportings),
    updatedAt: toBrt(r.updated_at_reportings),
    executedAt: toBrt(r.executed_at_reportings),
    dueAt: toBrt(r.due_at_reportings),
    createdBy: [r.first_name_user, r.last_name_user].filter(Boolean).join(' ') || null,
    imageCount: num(r.image_count) ?? 0,
    latitude: num(r.latitude_reportings),
    longitude: num(r.longitude_reportings),
  };
}

function reportingFilter({
  foundAtAfter = '',
  foundAtBefore = '',
  origin = '',
  occurrenceKind = '',
  excludeOccurrenceKind = '',
}) {
  const where = [];
  const params = {};
  if (isDay(foundAtAfter)) {
    where.push(`${LOCAL('found_at_reportings')} >= CAST(:after AS DATE)`);
    params.after = foundAtAfter;
  }
  if (isDay(foundAtBefore)) {
    where.push(`${LOCAL('found_at_reportings')} <= CAST(:before AS DATE)`);
    params.before = foundAtBefore;
  }
  if (origin) {
    where.push(`get_json_object(form_data_reportings, '$.origem') = :origin`);
    params.origin = String(origin).slice(0, 100);
  }
  if (occurrenceKind) {
    where.push(`occurrence_kind_occurrence = :kind`);
    params.kind = String(occurrenceKind);
  } else if (excludeOccurrenceKind) {
    where.push(`coalesce(occurrence_kind_occurrence, '') <> :notKind`);
    params.notKind = String(excludeOccurrenceKind);
  }
  return { where: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

/**
 * Mesmo contrato de listReportings da API: occurrenceKind='90' (monitoração) por
 * padrão; '' = todas as naturezas. Traz os N mais recentes + o total exato.
 * Usado pelo filtro de período da aba Visão geral (rota /reportings).
 */
export async function listReportings(
  _token,
  companyUuid,
  {
    pageSize = 100,
    foundAtAfter = '',
    foundAtBefore = '',
    origin = '',
    maxPages = 0,
    occurrenceKind = '90',
    excludeOccurrenceKind = '',
    includeUsage = false,
  } = {},
) {
  const t0 = Date.now();
  const hasDateFilter = isDay(foundAtAfter) || isDay(foundAtBefore);
  const size = Math.min(parseInt(pageSize) || 100, 100);
  const limit = hasDateFilter || maxPages > 0 ? Math.min(size * (maxPages > 0 ? maxPages : 20), 2000) : size;
  // A tela mostra a origem pelo nome; a base guarda o código.
  const labels = origin ? await getLabels(companyUuid) : null;
  const { where, params } = reportingFilter({
    foundAtAfter,
    foundAtBefore,
    origin: origin ? codeFor(labels.origin, origin) : '',
    occurrenceKind,
    excludeOccurrenceKind,
  });

  const [rows, count, usageData] = await Promise.all([
    sampleRows(companyUuid, where, params, limit),
    query(companyUuid, `SELECT COUNT(*) AS total FROM ${T}.silver.apontamentos ${where}`, params),
    includeUsage
      ? listReportings(_token, companyUuid, {
          pageSize,
          foundAtAfter,
          foundAtBefore,
          origin,
          maxPages,
          occurrenceKind: '',
          excludeOccurrenceKind: '',
        })
      : null,
  ]);
  const totalCount = Number(count[0]?.total || 0);
  const reportings = rows;
  const filterLabel = [
    foundAtAfter && 'data',
    origin && `origem:${origin}`,
    occurrenceKind && `natureza:${occurrenceKind}`,
  ]
    .filter(Boolean)
    .join('+');
  console.log(
    `[Databricks/Reporting] ${companyUuid.slice(0, 8)}… → ${reportings.length}/${totalCount} (${filterLabel || 'todas'}) ${Date.now() - t0}ms`,
  );
  return {
    usageData,
    reportings,
    totalCount,
    page1Count: totalCount,
    totalPages: Math.max(1, Math.ceil(totalCount / size)),
    latencyMs: Date.now() - t0,
    isFirstPage: !hasDateFilter && !origin && totalCount > reportings.length,
  };
}

// N apontamentos mais recentes do filtro, com a quantidade de fotos de cada um.
async function sampleRows(companyUuid, where, params, limit) {
  const [rows, labels] = await Promise.all([
    query(
      companyUuid,
      `WITH sample AS (
       SELECT ${REPORTING_COLUMNS} FROM ${T}.silver.apontamentos ${where}
       ORDER BY found_at_reportings DESC NULLS LAST LIMIT ${Number(limit)}
     ),
     photos AS (
       SELECT reporting_id, COUNT(*) AS image_count FROM ${T}.silver.imagens
       WHERE reporting_id IN (SELECT uuid_reportings FROM sample) GROUP BY reporting_id
     )
     SELECT sample.*, coalesce(photos.image_count, 0) AS image_count
     FROM sample LEFT JOIN photos ON photos.reporting_id = sample.uuid_reportings
     ORDER BY found_at_reportings DESC NULLS LAST`,
      params,
    ),
    getLabels(companyUuid),
  ]);
  return rows.map((r) => reportingRow(r, labels));
}

// O cache pertence à sessão já validada. A renovação do token descarta os dados
// anteriores e toda leitura volta a verificar o vencimento da credencial.
const unitCaches = new WeakMap();

// Uma sessão já validada não precisa entrar na fila de consultas SQL.
function verifiedSession(cred) {
  credentialFor(cred.companyUuid);
  const cached = sessions.get(cred);
  return cached && cached.expiresAt > Date.now() + 300000 ? cached.pending : withSlot(() => sessionFor(cred));
}
const cacheTtl = Number(process.env.KARTADO_CACHE_TTL_MS || 600_000);
async function unitNamespaces(companyUuid) {
  const session = await verifiedSession(credentialFor(companyUuid));
  let namespaces = unitCaches.get(session);
  if (!namespaces) {
    namespaces = new Map();
    unitCaches.set(session, namespaces);
  }
  return namespaces;
}

export async function clearReportingPages(companyUuid) {
  (await unitNamespaces(companyUuid)).delete('reportings');
}

export async function cachedUnit(
  companyUuid,
  key,
  load,
  { force = false, ttl = cacheTtl, complete = () => true, namespace = 'dashboard' } = {},
) {
  const namespaces = await unitNamespaces(companyUuid);
  let state = namespaces.get(namespace);
  if (!state) {
    state = { cache: createBoundedCache({ max: 24, ttlMs: cacheTtl }), pending: new Map() };
    namespaces.set(namespace, state);
  }
  if (force) state.cache.delete(key);
  if (state.pending.has(key)) return state.pending.get(key);
  const hit = state.cache.get(key);
  if (hit) return hit.value;
  const pending = Promise.resolve()
    .then(load)
    .then((value) => {
      if (ttl > 0 && complete(value)) state.cache.set(key, value, ttl);
      return value;
    })
    .finally(() => state.pending.delete(key));
  state.pending.set(key, pending);
  return pending;
}

// Mesmas datas civis de toBrt, inclusive antes de 2019. A unidade inteira
// é agrupada sem fotos, descrições, paginação ou transferência de linhas individuais.
export async function reportingTrends(companyUuid) {
  const rows = await query(
    companyUuid,
    `
    WITH base AS (
      SELECT created_at_reportings, executed_at_reportings
      FROM production.silver.apontamentos WHERE occurrence_kind_occurrence='90'
    )
    SELECT 'created' AS kind, date_format(created_at_reportings - INTERVAL 3 HOURS,'yyyy-MM-dd') AS day_key, COUNT(*) AS n
    FROM base GROUP BY 2
    UNION ALL
    SELECT 'executed' AS kind, date_format(executed_at_reportings - INTERVAL 3 HOURS,'yyyy-MM-01') AS day_key, COUNT(*) AS n
    FROM base WHERE executed_at_reportings IS NOT NULL GROUP BY 2`,
  );
  let total = 0;
  const items = rows.map((row) => {
    const weight = Number(row.n);
    const created = row.kind === 'created';
    if (created) total += weight;
    return {
      dataCriacao: created ? row.day_key : null,
      dataExecucao: created ? null : row.day_key,
      weight,
      series: row.kind,
    };
  });
  return { items, total };
}

export async function loadCompanyDashboard(
  companyUuid,
  { summaryOnly = false, overviewOnly = false, force = false, sampleSize = 100 } = {},
) {
  const day = brtDay();
  if (force) {
    // Atualizar dados também invalida as abas da unidade, inclusive coletas antigas em andamento.
    const session = await verifiedSession(credentialFor(companyUuid));
    unitCaches.delete(session);
  }
  const core = cachedUnit(
    companyUuid,
    'core:' + day + ':' + sampleSize,
    () => loadDashboardCore(companyUuid, sampleSize),
    { complete: (d) => !d.users.error && d.reportings.statusCounts !== null },
  );
  if (summaryOnly) return core;
  if (overviewOnly) {
    // O resumo dos cartões já contém a contagem de ativos e as séries de uso.
    const [base, extra] = await Promise.all([
      core,
      cachedUnit(
        companyUuid,
        'overview:' + day,
        async () => {
          const [job, photos15d] = await Promise.all([
            listJobProgress(null, companyUuid),
            listPhotosForCompany(null, companyUuid, { countsOnly: true }),
          ]);
          return { job, photos15d };
        },
        { complete: (d) => !d.job?.error && !d.photos15d.error },
      ),
    ]);
    return { ...base, ...extra, inventory: { totalCount: base.assetCount } };
  }
  const [base, extras] = await Promise.all([
    core,
    cachedUnit(
      companyUuid,
      'extras:' + day,
      async () => {
        const [inventory, job, firm, photos15d] = await Promise.all([
          listInventoryCounts(null, companyUuid),
          listJobProgress(null, companyUuid),
          listFirmCounts(null, companyUuid),
          listPhotosForCompany(null, companyUuid, { foundAtAfter: brtDay(15) }),
        ]);
        return { inventory, job, firm, photos15d };
      },
      { complete: (d) => Object.values(d).every((part) => !part?.error) },
    ),
  ]);
  return { ...base, ...extras };
}

/**
 * Carga do dashboard de uma concessão em poucas consultas agregadas.
 * Devolve os mesmos blocos que kartado.service.mjs monta para
 * buildConcessaoDashboard: { users, reportings, inventory, job, firm, reportingsMes, photos15d }.
 * Contagens: apontamentos = monitoração ('90'); "uso" = todas as naturezas.
 */
// Uma única consulta por unidade. Apenas a linha do total de programações
// recebe os agregados, mesmo quando não há programação ativa no mês.
async function healthMetrics(companyUuid, day) {
  const t0 = Date.now();
  const monthStart = day.slice(0, 7) + '-01';
  const rows = await query(
    companyUuid,
    `
    WITH health_usage AS (${dashboardCountsSql()}),
    health_photos AS (
      SELECT COUNT(*) AS fotos, COUNT(DISTINCT reporting_id) AS com_foto
      FROM ${T}.silver.imagens WHERE ${LOCAL('datetime')} >= CAST(:after AS DATE)
    ), jobs AS (${jobRowsSql()})
    SELECT j.*, m.* FROM jobs j
    LEFT JOIN (SELECT u.*, p.* FROM health_usage u CROSS JOIN health_photos p) m
    ON j.total IS NOT NULL`,
    { mes: monthStart, after: brtDay(15) },
  );
  const totals = rows.find((r) => r.total != null);
  if (totals?.todos == null || totals.fotos == null || totals.com_foto == null || totals.dias == null)
    throw Error('Resumo de saúde incompleto');
  const { items, totalCount } = parseJobs(rows);
  return {
    ...dashboardCoreResult(companyUuid, t0, monthStart, totals, [], [], null),
    job: summarizeJobs(items, totalCount, companyUuid, t0),
    photos15d: { reportingCount: Number(totals.com_foto), totalPhotos: Number(totals.fotos), error: null },
  };
}

export async function loadHealthDashboard(companyUuid, { force = false, compact = false } = {}) {
  if (compact) {
    const day = brtDay();
    try {
      return await cachedUnit(companyUuid, 'health-metrics:' + day, () => healthMetrics(companyUuid, day), { force });
    } catch {
      console.warn('[Databricks] Resumo de saúde indisponível, usando consultas separadas.');
    }
  }
  return cachedUnit(
    companyUuid,
    'health:' + brtDay(),
    async () => {
      const [base, job, photos15d] = await Promise.all([
        loadDashboardCore(companyUuid, 100, true),
        listJobProgress(null, companyUuid),
        listPhotosForCompany(null, companyUuid, { countsOnly: true }),
      ]);
      return { ...base, job, photos15d };
    },
    { force, complete: (d) => !d.job?.error && !d.photos15d.error && d.reportings.statusCounts !== null },
  );
}
function dashboardCountsSql() {
  const local = LOCAL('found_at_reportings');
  return `
    SELECT COUNT_IF(occurrence_kind_occurrence = '90') AS monitoracao,
           COUNT_IF(occurrence_kind_occurrence = '2') AS ativos,
           COUNT(*) AS todos,
           COUNT_IF(occurrence_kind_occurrence = '90' AND ${local} >= CAST(:mes AS DATE)) AS monitoracao_mes,
           COUNT_IF(${local} >= CAST(:mes AS DATE)) AS todos_mes,
           array_sort(collect_set(CASE WHEN ${local} >= date_sub(${TODAY}, 45) THEN CAST(${local} AS STRING) END)) AS dias,
           MAX(updated_at_reportings) AS ultima
    FROM ${T}.silver.apontamentos`;
}
async function loadDashboardCore(companyUuid, sampleSize, healthOnly = false) {
  const t0 = Date.now();
  const monthStart = `${brtDay().slice(0, 7)}-01`;
  const countsSql = dashboardCountsSql();
  // Status de TODAS as monitorações (não só da amostra exibida).
  const statusSql = `SELECT ${STATUS_SQL} AS status, COUNT(*) AS n FROM ${T}.silver.apontamentos
    WHERE occurrence_kind_occurrence = '90' GROUP BY 1 ORDER BY 2 DESC`;
  const fail = (step) => (e) => {
    console.warn(`[Databricks/${step}] ${companyUuid.slice(0, 8)}… erro: ${e.message}`);
    return { error: e.message };
  };
  const [counts, statuses, sample, users] = await Promise.all([
    query(companyUuid, countsSql, { mes: monthStart }),
    query(companyUuid, statusSql).catch(fail('Status')),
    sampleRows(companyUuid, `WHERE occurrence_kind_occurrence = '90'`, {}, sampleSize),
    healthOnly ? null : listUsers(null, companyUuid).catch(fail('Users')),
  ]);
  return dashboardCoreResult(companyUuid, t0, monthStart, counts[0] || {}, statuses, sample, users);
}
function dashboardCoreResult(companyUuid, t0, monthStart, c, statuses, sample, users) {
  const days = parseArray(c.dias);
  const monitoracao = Number(c.monitoracao || 0);
  const todos = Number(c.todos || 0);
  const usage = { reportings: [], totalCount: todos, activeDays: days };
  const reportings = {
    reportings: sample,
    totalCount: monitoracao,
    page1Count: monitoracao,
    totalPages: Math.max(1, Math.ceil(monitoracao / 100)),
    isFirstPage: monitoracao > sample.length,
    usageData: usage,
    statusCounts: Array.isArray(statuses)
      ? statuses.map((s) => ({ name: s.status, count: Number(s.n), group: reportingStatusGroup(s.status) }))
      : null,
    dataAte: toBrt(c.ultima),
    latencyMs: Date.now() - t0,
  };
  const reportingsMes = {
    reportings: [],
    totalCount: Number(c.monitoracao_mes || 0),
    usageData: {
      reportings: [],
      totalCount: Number(c.todos_mes || 0),
      activeDays: days.filter((d) => d >= monthStart),
    },
  };
  console.log(
    `[Databricks/Dashboard] ${companyUuid.slice(0, 8)}… ${monitoracao} monitorações / ${todos} registros (resumo) ${Date.now() - t0}ms`,
  );
  return {
    assetCount: c.ativos == null ? null : Number(c.ativos),
    users: users?.error ? { users: [], totalCount: 0, error: users.error } : users,
    reportings,
    reportingsMes,
  };
}

// Abas Apontamentos/Inventário: o cliente segue o número de páginas que o servidor
// informa. Com 100 por página (tamanho da API REST) a Rio Minas exigia 2.131 páginas;
// com 10 mil são 22, e cada resposta fica bem abaixo do limite INLINE (25 MB).
export const DATABRICKS_REPORTING_PAGE_SIZE = 10_000;
const REPORTING_PAGE_TIMEOUT_MS = 120_000;

/** Página lógica de DATABRICKS_REPORTING_PAGE_SIZE registros: mesmo contrato de listReportingPage. */
export async function listReportingPage(_token, companyUuid, page = 1, kind = 'reportings') {
  if (!['reportings', 'inventory'].includes(kind)) throw { httpStatus: 400, message: 'Tipo de registro invalido.' };
  const filter =
    kind === 'inventory' ? `coalesce(occurrence_kind_occurrence, '') <> '90'` : `occurrence_kind_occurrence = '90'`;
  const size = DATABRICKS_REPORTING_PAGE_SIZE;
  const offset = (page - 1) * size;
  const options = { timeoutMs: REPORTING_PAGE_TIMEOUT_MS };
  const [rows, count, labels] = await Promise.all([
    query(
      companyUuid,
      `WITH sample AS (
         SELECT ${REPORTING_COLUMNS} FROM ${T}.silver.apontamentos WHERE ${filter}
         ORDER BY uuid_reportings LIMIT ${size} OFFSET ${offset}
       ),
       photos AS (
         SELECT reporting_id, COUNT(*) AS image_count FROM ${T}.silver.imagens
         WHERE reporting_id IN (SELECT uuid_reportings FROM sample) GROUP BY reporting_id
       )
       SELECT sample.*, coalesce(photos.image_count, 0) AS image_count
       FROM sample LEFT JOIN photos ON photos.reporting_id = sample.uuid_reportings
       ORDER BY uuid_reportings`,
      {},
      options,
    ),
    query(companyUuid, `SELECT COUNT(*) AS total FROM ${T}.silver.apontamentos WHERE ${filter}`, {}, options),
    getLabels(companyUuid),
  ]);
  const totalCount = Number(count[0]?.total || 0);
  return {
    items: rows.map((r) => reportingRow(r, labels)),
    totalCount,
    totalPages: Math.max(1, Math.ceil(totalCount / size)),
    failedRecords: [],
  };
}

// ── Usuários e equipes: só quem teve atividade nos últimos 30 dias ──────────
// O Databricks não tem cadastro de usuários nem de equipes, e nenhum identificador
// do usuário: agrupa pelo nome e lista as equipes, para homônimos ficarem visíveis.
export async function listUsers(_token, companyUuid, { search = '' } = {}) {
  const t0 = Date.now();
  const params = { days: ACTIVITY_DAYS };
  let filter = '';
  if (search) {
    filter = `AND lower(concat_ws(' ', first_name_user, last_name_user)) LIKE :term`;
    params.term = `%${String(search).toLowerCase().slice(0, 100)}%`;
  }
  const rows = await query(
    companyUuid,
    `SELECT trim(concat_ws(' ', first_name_user, last_name_user)) AS nome,
            COUNT(*) AS registros, MAX(created_at_reportings) AS ultima,
            array_sort(collect_set(name_firm)) AS equipes
     FROM ${T}.silver.apontamentos
     WHERE ${NOT_INVENTORY}
       AND created_at_reportings >= date_sub(${TODAY}, CAST(:days AS INT))
       AND first_name_user IS NOT NULL ${filter}
     GROUP BY 1 ORDER BY registros DESC`,
    params,
  );
  const users = rows.map((r) => ({
    id: r.nome,
    fullName: r.nome,
    activityOnly: true,
    registros: Number(r.registros),
    ultimaAtividade: toBrt(r.ultima),
    equipes: parseArray(r.equipes),
  }));
  console.log(
    `[Databricks/Users] ${companyUuid.slice(0, 8)}… → ${users.length} com atividade em ${ACTIVITY_DAYS}d (${Date.now() - t0}ms)`,
  );
  return { users, totalCount: users.length, totalPages: 1, latencyMs: Date.now() - t0 };
}

export async function listFirmCounts(_token, companyUuid) {
  const t0 = Date.now();
  try {
    const rows = await query(
      companyUuid,
      `SELECT uuid_firm, first(name_firm) AS nome, COUNT(*) AS registros
       FROM ${T}.silver.apontamentos
       WHERE ${NOT_INVENTORY} AND uuid_firm IS NOT NULL
         AND created_at_reportings >= date_sub(${TODAY}, CAST(:days AS INT))
       GROUP BY uuid_firm ORDER BY registros DESC`,
      { days: ACTIVITY_DAYS },
    );
    const firms = rows.map((r) => ({
      uuid: r.uuid_firm,
      nome: r.nome || '—',
      ativo: true,
      registros: Number(r.registros),
    }));
    return { total: firms.length, totalCadastrado: null, firms, latencyMs: Date.now() - t0, error: null };
  } catch (e) {
    console.warn(`[Databricks/Firm] ${companyUuid.slice(0, 8)}… erro: ${e.message}`);
    return { total: null, totalCadastrado: null, firms: [], latencyMs: Date.now() - t0, error: e.message };
  }
}

// ── Inventário (natureza '2') ────────────────────────────────────────────────
export async function listInventoryCounts(_token, companyUuid) {
  const t0 = Date.now();
  const inventory = `${T}.silver.apontamentos WHERE occurrence_kind_occurrence = '2'`;
  const [totals, items, byType] = await Promise.allSettled([
    query(
      companyUuid,
      `WITH inv AS (SELECT uuid_reportings FROM ${inventory}),
       img AS (SELECT DISTINCT reporting_id FROM ${T}.silver.imagens)
       SELECT COUNT(*) AS total, COUNT(img.reporting_id) AS com_foto
       FROM inv LEFT JOIN img ON img.reporting_id = inv.uuid_reportings`,
    ),
    query(
      companyUuid,
      `SELECT uuid_reportings, number_reportings, road_name_reportings, km_reportings, name_occurrence, found_at_reportings
       FROM ${inventory}
         AND uuid_reportings IN (SELECT reporting_id FROM ${T}.silver.imagens)
       ORDER BY found_at_reportings DESC NULLS LAST LIMIT 300`,
    ),
    query(
      companyUuid,
      `SELECT coalesce(name_occurrence, 'Não identificado') AS name, COUNT(*) AS count
       FROM ${inventory} GROUP BY 1 ORDER BY 2 DESC LIMIT 30`,
    ),
  ]);
  const errors = [
    totals.status === 'rejected' && `total: ${totals.reason?.message}`,
    items.status === 'rejected' && `itens: ${items.reason?.message}`,
    byType.status === 'rejected' && `porTipo: ${byType.reason?.message}`,
  ].filter(Boolean);
  const t = totals.status === 'fulfilled' ? totals.value[0] : null;
  return {
    totalCount: t ? Number(t.total) : null,
    withImageCount: t ? Number(t.com_foto) : null,
    inventoryItems:
      items.status === 'fulfilled'
        ? items.value.map((r) => ({
            id: r.uuid_reportings,
            uuid: r.uuid_reportings,
            name: r.number_reportings,
            description: null,
            location: null,
            roadName: r.road_name_reportings,
            km: num(r.km_reportings),
            category: r.name_occurrence,
            foundAt: toBrt(r.found_at_reportings),
          }))
        : [],
    typeSample: [],
    byType: byType.status === 'fulfilled' ? byType.value.map((r) => ({ name: r.name, count: Number(r.count) })) : null,
    latencyMs: Date.now() - t0,
    error: errors.length ? errors.join(' | ') : null,
  };
}

// ── Programações (jobs) ──────────────────────────────────────────────────────
export async function listJobRows(companyUuid) {
  return parseJobs(await query(companyUuid, jobRowsSql()));
}
function jobRowsSql() {
  // Uma consulta: as programações ativas no mês + o total não arquivado (linha extra, uuid nulo).
  const active = `coalesce(lower(archived), 'false') <> 'true'`;
  return `SELECT uuid, title, number, start_date, end_date, progress, reporting_count, executed_reportings, NULL AS total
     FROM ${T}.silver.programacoes
     WHERE ${active}
       AND start_date <= last_day(${TODAY})
       AND coalesce(end_date, DATE'9999-12-31') >= trunc(${TODAY}, 'MM')
     UNION ALL
     SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, COUNT(*) FROM ${T}.silver.programacoes WHERE ${active}`;
}
function parseJobs(result) {
  const rows = result.filter((r) => r.uuid);
  const count = result.filter((r) => !r.uuid);
  return {
    items: rows.map((r) => ({
      uuid: r.uuid,
      title: r.title,
      number: r.number,
      startDate: r.start_date,
      endDate: r.end_date,
      // O Databricks guarda o progresso de 0 a 1; a API e summarizeJobs usam 0 a 100.
      progress: Math.round((num(r.progress) ?? 0) * 100),
      reportingCount: num(r.reporting_count) ?? 0,
      executedReportings: num(r.executed_reportings) ?? 0,
    })),
    totalCount: Number(count[0]?.total || 0),
  };
}

// ── Fotos (últimos N dias) ───────────────────────────────────────────────────
export async function listPhotosForCompany(_token, companyUuid, { foundAtAfter = '', countsOnly = false } = {}) {
  const t0 = Date.now();
  try {
    const params = { after: isDay(foundAtAfter) ? foundAtAfter : brtDay(15) };
    const window = `${LOCAL('datetime')} >= CAST(:after AS DATE)`;
    const [summary, photos] = await Promise.all([
      query(
        companyUuid,
        `SELECT COUNT(*) AS fotos, COUNT(DISTINCT reporting_id) AS apontamentos
         FROM ${T}.silver.imagens WHERE ${window}`,
        params,
      ),
      countsOnly
        ? []
        : query(
            companyUuid,
            `SELECT uuid, reporting_id, link, description, datetime FROM ${T}.silver.imagens
         WHERE ${window} ORDER BY datetime DESC LIMIT 100`,
            params,
          ),
    ]);
    const list = photos.map((p) => ({
      id: p.uuid,
      url: p.link,
      thumbnail: p.link,
      caption: p.description || null,
      reportingUuid: p.reporting_id,
      foundAt: toBrt(p.datetime),
    }));
    return {
      photos: list,
      reportingUuids: [...new Set(list.map((p) => p.reportingUuid).filter(Boolean))],
      reportingCount: Number(summary[0]?.apontamentos || 0),
      totalPhotos: Number(summary[0]?.fotos || 0),
      totalFetched: list.length,
      usedParams: 'databricks',
      latencyMs: Date.now() - t0,
      error: null,
    };
  } catch (e) {
    console.warn(`[Databricks/Photos] ${companyUuid.slice(0, 8)}… erro: ${e.message}`);
    return {
      photos: [],
      reportingUuids: [],
      totalPhotos: null,
      totalFetched: 0,
      latencyMs: Date.now() - t0,
      error: e.message,
    };
  }
}

// ── RDO: dias distintos com RDO no mês corrente ──────────────────────────────
export async function listMDRDays(_token, companyUuid) {
  const t0 = Date.now();
  try {
    const rows = await query(
      companyUuid,
      `SELECT COUNT(DISTINCT date) AS dias, COUNT(*) AS rdos FROM ${T}.silver.rdo
       WHERE date_format(try_to_timestamp(date, 'dd-MM-yyyy'), 'yyyy-MM') = :month`,
      { month: brtDay().slice(0, 7) },
    );
    return {
      diasComMDR: Number(rows[0]?.dias || 0),
      mdrsNoMes: Number(rows[0]?.rdos || 0),
      latencyMs: Date.now() - t0,
      error: null,
    };
  } catch (e) {
    return { diasComMDR: null, mdrsNoMes: null, latencyMs: Date.now() - t0, error: e.message };
  }
}

// ── RDO (Relatório Diário de Obra) do mês ────────────────────────────────────
// silver.rdo guarda a data como texto "dd-MM-yyyy". As tabelas de detalhe usam
// nomes diferentes para o RDO: mdruuid (mão de obra, ocorrências), mdr_uuid
// (veículos), id_rdo (equipamentos, recursos), multiple_daily_report_id (imagens).
const rdoDayCol = (col = 'date') => `try_to_date(${col}, 'dd-MM-yyyy')`;
const RDO_DAY = rdoDayCol();
const isMonth = (v) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v || '');
const rdoDay = (v) => {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(v || ''));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};
// Só links do app da Kartado (abrem com o login da própria pessoa).
const appLink = (v) => (/^https:\/\/app\.kartado\.com\.br\//.test(v || '') ? v : null);

export async function listRdos(companyUuid, { month = '' } = {}) {
  const t0 = Date.now();
  const params = { month: isMonth(month) ? month : brtDay().slice(0, 7) };
  const monthOf = (col) => `date_format(${rdoDayCol(col)}, 'yyyy-MM') = :month`;
  const inMonth = monthOf('date');
  const [rows, roles, occurrences, months] = await Promise.all([
    query(
      companyUuid,
      `WITH r AS (SELECT * FROM ${T}.silver.rdo WHERE ${inMonth}),
       w AS (SELECT mdruuid AS id, SUM(amount) AS n FROM ${T}.silver.rdo_workers WHERE mdruuid IN (SELECT uuid FROM r) GROUP BY 1),
       v AS (SELECT mdr_uuid AS id, SUM(amount) AS n FROM ${T}.silver.rdo_vehicles WHERE mdr_uuid IN (SELECT uuid FROM r) GROUP BY 1),
       e AS (SELECT id_rdo AS id, SUM(amount) AS n FROM ${T}.silver.rdo_equipment WHERE id_rdo IN (SELECT uuid FROM r) GROUP BY 1),
       o AS (SELECT mdruuid AS id, COUNT(*) AS n FROM ${T}.silver.rdo_occurrences WHERE mdruuid IN (SELECT uuid FROM r) GROUP BY 1),
       a AS (SELECT mdruuid AS id, COUNT(*) AS n FROM ${T}.silver.rdo_reporting_relationship WHERE mdruuid IN (SELECT uuid FROM r) GROUP BY 1),
       f AS (SELECT multiple_daily_report_id AS id, COUNT(*) AS n FROM ${T}.silver.rdo_images WHERE multiple_daily_report_id IN (SELECT uuid FROM r) GROUP BY 1)
       SELECT r.uuid, r.number, r.link, r.date, r.firm, r.subcompany, r.responsible, r.inspector, r.approval_step,
              r.day_without_work, r.morning_weather, r.afternoon_weather, r.morning_conditions, r.afternoon_conditions,
              coalesce(w.n, 0) AS trabalhadores, coalesce(v.n, 0) AS veiculos, coalesce(e.n, 0) AS equipamentos,
              coalesce(o.n, 0) AS ocorrencias, coalesce(a.n, 0) AS apontamentos, coalesce(f.n, 0) AS imagens
       FROM r LEFT JOIN w ON w.id = r.uuid LEFT JOIN v ON v.id = r.uuid LEFT JOIN e ON e.id = r.uuid
              LEFT JOIN o ON o.id = r.uuid LEFT JOIN a ON a.id = r.uuid LEFT JOIN f ON f.id = r.uuid
       ORDER BY ${RDO_DAY} DESC, r.number DESC LIMIT 1000`,
      params,
    ),
    query(
      companyUuid,
      `SELECT role, SUM(amount) AS n FROM ${T}.silver.rdo_workers
       WHERE mdruuid IN (SELECT uuid FROM ${T}.silver.rdo WHERE ${inMonth})
       GROUP BY 1 ORDER BY 2 DESC LIMIT 15`,
      params,
    ),
    query(
      companyUuid,
      `SELECT r.number, r.date, o.origin, o.description, o.extra_info, o.starts_at, o.ends_at, o.impact_duration
       FROM ${T}.silver.rdo_occurrences o JOIN ${T}.silver.rdo r ON r.uuid = o.mdruuid
       WHERE ${monthOf('r.date')}
       ORDER BY ${rdoDayCol('r.date')} DESC LIMIT 50`,
      params,
    ),
    // Meses com RDO, para o seletor (últimos 12).
    query(
      companyUuid,
      `SELECT date_format(${RDO_DAY}, 'yyyy-MM') AS mes, COUNT(*) AS n FROM ${T}.silver.rdo
       WHERE ${RDO_DAY} IS NOT NULL GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,
    ),
  ]);
  const rdos = rows.map((r) => ({
    uuid: r.uuid,
    numero: r.number || null,
    link: appLink(r.link),
    data: rdoDay(r.date),
    equipe: r.firm || null,
    subempreiteira: r.subcompany || null,
    responsavel: r.responsible || null,
    fiscal: r.inspector || null,
    aprovacao: r.approval_step || null,
    semTrabalho: String(r.day_without_work).toLowerCase() === 'sim',
    clima: [r.morning_weather, r.afternoon_weather].filter((w) => w && w !== 'Não se aplica').join(' / ') || null,
    condicoes:
      [r.morning_conditions, r.afternoon_conditions].filter((w) => w && w !== 'Não se aplica').join(' / ') || null,
    trabalhadores: num(r.trabalhadores) ?? 0,
    veiculos: num(r.veiculos) ?? 0,
    equipamentos: num(r.equipamentos) ?? 0,
    ocorrencias: num(r.ocorrencias) ?? 0,
    apontamentos: num(r.apontamentos) ?? 0,
    imagens: num(r.imagens) ?? 0,
  }));
  const count = (key) => {
    const m = new Map();
    for (const r of rdos) m.set(r[key] || 'Não informado', (m.get(r[key] || 'Não informado') || 0) + 1);
    return [...m].map(([name, n]) => ({ name, count: n })).sort((a, b) => b.count - a.count);
  };
  const sum = (key) => rdos.reduce((total, r) => total + r[key], 0);
  console.log(
    `[Databricks/RDO] ${companyUuid.slice(0, 8)}… ${params.month}: ${rdos.length} RDOs (${Date.now() - t0}ms)`,
  );
  return {
    mes: params.month,
    meses: months.map((m) => ({ mes: m.mes, total: Number(m.n) })),
    resumo: {
      rdos: rdos.length,
      dias: new Set(rdos.map((r) => r.data).filter(Boolean)).size,
      diasSemTrabalho: new Set(rdos.filter((r) => r.semTrabalho).map((r) => r.data)).size,
      trabalhadores: sum('trabalhadores'),
      veiculos: sum('veiculos'),
      equipamentos: sum('equipamentos'),
      ocorrencias: sum('ocorrencias'),
      apontamentos: sum('apontamentos'),
    },
    porAprovacao: count('aprovacao'),
    porEquipe: count('equipe').slice(0, 15),
    maoDeObra: roles.map((r) => ({ name: r.role || 'Não informado', count: num(r.n) ?? 0 })),
    ocorrencias: occurrences.map((o) => ({
      rdo: o.number || null,
      data: rdoDay(o.date),
      origem: o.origin || null,
      descricao: o.description || null,
      detalhe: o.extra_info || null,
      inicio: o.starts_at || null,
      fim: o.ends_at || null,
      duracao: o.impact_duration || null,
    })),
    rdos,
    latencyMs: Date.now() - t0,
  };
}

// ── Contratos ────────────────────────────────────────────────────────────────
// silver.contratos/secoes_contrato + gold.itens_contratuais/utilizacoes/avaliacoes_campo.
export async function listContracts(companyUuid) {
  const t0 = Date.now();
  const [contracts, sections, items, lowBalance, usage, ratings] = await Promise.all([
    query(
      companyUuid,
      `SELECT uuid, link, nome, status_nome, empresa_nome, numero_objeto, criado_por_nome,
              data_inicio_contrato, data_fim_contrato, valor_gasto, valor_total
       FROM ${T}.silver.contratos ORDER BY data_inicio_contrato DESC NULLS LAST`,
    ),
    query(companyUuid, `SELECT contrato_id, tipo, COUNT(*) AS n FROM ${T}.silver.secoes_contrato GROUP BY 1, 2`),
    query(
      companyUuid,
      `SELECT contrato_id, COUNT(*) AS itens, SUM(valor_utilizado) AS utilizado,
              SUM(quantidade * preco_unitario) AS previsto
       FROM ${T}.gold.itens_contratuais GROUP BY 1`,
    ),
    // Itens com menos de 10% do saldo (ou esgotados).
    query(
      companyUuid,
      `SELECT contrato_id, codigo_item, nome, unidade_medida, tipo_item, quantidade, quantidade_restante
       FROM ${T}.gold.itens_contratuais
       WHERE quantidade > 0 AND quantidade_restante / quantidade < 0.1
       ORDER BY quantidade_restante / quantidade, nome LIMIT 30`,
    ),
    query(
      companyUuid,
      `SELECT coalesce(status_aprovacao, 'não informado') AS status, tipo_item, COUNT(*) AS n, SUM(valor_total) AS valor
       FROM ${T}.gold.utilizacoes GROUP BY 1, 2 ORDER BY 3 DESC`,
    ),
    query(
      companyUuid,
      `SELECT contract_id, contrato_nome, nome, numero, data_execucao, status_avaliacao, status_aprovacao,
              nota_media_ponderada, boletim_medicao_numero
       FROM ${T}.gold.avaliacoes_campo ORDER BY data_execucao DESC NULLS LAST LIMIT 30`,
    ),
  ]);
  const byContract = (rows, key = 'contrato_id') => {
    const m = new Map();
    for (const r of rows) m.set(r[key], [...(m.get(r[key]) || []), r]);
    return m;
  };
  const sectionMap = byContract(sections);
  const itemMap = new Map(items.map((r) => [r.contrato_id, r]));
  const contractName = new Map(contracts.map((c) => [c.uuid, c.nome]));
  const result = {
    contratos: contracts.map((c) => {
      const total = num(c.valor_total);
      const gasto = num(c.valor_gasto);
      const it = itemMap.get(c.uuid);
      return {
        uuid: c.uuid,
        link: appLink(c.link),
        nome: c.nome || null,
        status: c.status_nome || null,
        empresa: c.empresa_nome || null,
        numeroObjeto: c.numero_objeto || null,
        responsavel: c.criado_por_nome || null,
        inicio: c.data_inicio_contrato || null,
        fim: c.data_fim_contrato || null,
        valorTotal: total,
        valorGasto: gasto,
        pctGasto: total > 0 && gasto != null ? Math.round((gasto / total) * 1000) / 10 : null,
        tipos: (sectionMap.get(c.uuid) || []).map((s) => ({ tipo: s.tipo, secoes: Number(s.n) })),
        itens: it ? Number(it.itens) : 0,
      };
    }),
    itensSaldoBaixo: lowBalance.map((i) => ({
      contrato: contractName.get(i.contrato_id) || null,
      codigo: i.codigo_item || null,
      nome: i.nome || null,
      unidade: i.unidade_medida || null,
      tipo: i.tipo_item || null,
      quantidade: num(i.quantidade),
      restante: num(i.quantidade_restante),
    })),
    utilizacoes: usage.map((u) => ({
      status: u.status,
      tipo: u.tipo_item || null,
      registros: Number(u.n),
      valor: num(u.valor) ?? 0,
    })),
    avaliacoes: ratings.map((a) => ({
      contrato: a.contrato_nome || contractName.get(a.contract_id) || null,
      nome: a.nome || null,
      numero: a.numero || null,
      data: a.data_execucao || null,
      status: a.status_avaliacao || a.status_aprovacao || null,
      nota: num(a.nota_media_ponderada),
      boletim: a.boletim_medicao_numero || null,
    })),
    latencyMs: Date.now() - t0,
  };
  console.log(
    `[Databricks/Contratos] ${companyUuid.slice(0, 8)}… ${result.contratos.length} contratos (${Date.now() - t0}ms)`,
  );
  return result;
}

// ── "Dados até": última atualização carregada pela Kartado ──────────────────
export async function dataFreshness(companyUuid) {
  const rows = await query(companyUuid, `SELECT MAX(updated_at_reportings) AS ultima FROM ${T}.silver.apontamentos`);
  return toBrt(rows[0]?.ultima);
}

export async function listJobProgress(_token, companyUuid) {
  const t0 = Date.now();
  try {
    const { items, totalCount } = await listJobRows(companyUuid);
    return summarizeJobs(items, totalCount, companyUuid, t0);
  } catch (e) {
    console.warn(`[Databricks/Job] ${companyUuid.slice(0, 8)}… erro: ${e.message}`);
    return jobError(e, t0);
  }
}
