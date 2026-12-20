/**
 * Propeller — coleta somente leitura (GET) da API pública e resumo para o painel.
 *
 * - O token (PROPELLER_TOKEN) fica só no servidor; o navegador recebe o resumo pronto.
 * - Nenhum endpoint de escrita é chamado: o token tem readwrite:all e não existe
 *   escopo somente leitura na Propeller.
 * - A primeira coleta lê sites, levantamentos e os arquivos de cada levantamento
 *   (~750 chamadas); as seguintes releem só levantamentos novos ou recentes. Roda em
 *   segundo plano e o resultado fica em memória, renovado a cada PROPELLER_REFRESH_MS
 *   (padrão 3 h).
 */

import { createBoundedCache } from './bounded-cache.mjs';

const DEFAULT_BASE = 'https://api.propelleraero.com/v1';
const TIMEOUT_MS = 30_000;
const CONCURRENCY = 3; // limite de requisições da Propeller não é publicado
const MAX_PAGES = 50;
const DAY_MS = 86_400_000;

export class PropellerError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

// ── Configuração ──────────────────────────────────────────────────────────────
export function propellerConfig(env = process.env) {
  const token = (env.PROPELLER_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
  const base = (env.PROPELLER_API_URL || DEFAULT_BASE).replace(/\/$/, '');
  const refreshMs = Number(env.PROPELLER_REFRESH_MS) || 3 * 3_600_000;
  return { token, base, refreshMs, configured: Boolean(token) };
}

// O token só pode ir para a origem configurada (mesma proteção do Kartado).
export function buildPropellerUrl(base, path, params = {}) {
  // eslint-disable-next-line no-control-regex -- recusa de propósito caracteres de controle no caminho
  if (typeof path !== 'string' || !path.startsWith('/') || /[\u0000-\u001f\\]|\.\./.test(path)) {
    throw new PropellerError('Caminho da API Propeller inválido.', 400);
  }
  const expected = new URL(base);
  const url = new URL(`${base}${path}`);
  if (url.origin !== expected.origin) throw new PropellerError('Caminho fora da origem da Propeller.', 400);
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== '') url.searchParams.set(key, String(value));
  }
  return url.href;
}

// ── HTTP (GET apenas) ─────────────────────────────────────────────────────────
function createSemaphore(limit) {
  let active = 0;
  const queue = [];
  return {
    async run(task) {
      if (active >= limit) await new Promise((resolve) => queue.push(resolve));
      active++;
      try {
        return await task();
      } finally {
        active--;
        queue.shift()?.();
      }
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createPropellerClient({ token, base, fetchImpl = globalThis.fetch, wait = sleep } = {}) {
  const sem = createSemaphore(CONCURRENCY);

  async function get(path, params) {
    const url = buildPropellerUrl(base, path, params);
    for (let attempt = 0; ; attempt++) {
      const response = await sem.run(async () => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
        try {
          return await fetchImpl(url, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
            signal: ctrl.signal,
          });
        } catch (error) {
          return {
            ok: false,
            status: error?.name === 'AbortError' ? 504 : 0,
            headers: new Headers(),
            text: async () => '',
          };
        } finally {
          clearTimeout(timer);
        }
      });
      const retryable = response.status === 429 || response.status >= 500 || response.status === 0;
      if (retryable && attempt < 3) {
        const retryAfter = Number(response.headers?.get?.('Retry-After')) * 1000;
        await wait(retryAfter || 1000 * 2 ** attempt);
        continue;
      }
      const text = await response.text();
      let body;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { status: response.status, body };
    }
  }

  // Lista paginada por página (page) ou cursor (starting_after).
  async function list(path, { mode = 'page', limit = 100, params = {} } = {}) {
    const items = [];
    let page = 1;
    let cursor;
    for (let i = 0; i < MAX_PAGES; i++) {
      const query = { ...params, limit };
      if (mode === 'page') query.page = page;
      else if (cursor) query.starting_after = cursor;
      const { status, body } = await get(path, query);
      if (status === 404 && body?.errors?.some((e) => e.code === 'PAGE_OUT_OF_RANGE')) break;
      if (status !== 200) {
        const code = body?.errors?.[0]?.code || `HTTP_${status}`;
        throw new PropellerError(`Propeller respondeu ${status} (${code}) em ${path}.`, status === 401 ? 401 : 502);
      }
      const batch = Array.isArray(body?.results) ? body.results : [];
      items.push(...batch);
      const p = body?.pagination || {};
      if (mode === 'page') {
        if (batch.length < limit || (p.count != null && items.length >= p.count)) break;
        page++;
      } else {
        if (!p.has_more || !p.next_cursor) break;
        cursor = p.next_cursor;
      }
    }
    return items;
  }

  return { get, list };
}

// ── Coleta ────────────────────────────────────────────────────────────────────
const idOf = (ref) => (ref && typeof ref === 'object' ? ref.id : ref) ?? null;
const RECENT_MS = 3 * DAY_MS;

export function filesSummary(files) {
  return {
    count: files.length,
    bytes: files.reduce((sum, file) => sum + (Number(file.size_bytes) || 0), 0),
    types: [...new Set(files.map((file) => file.type).filter(Boolean))].sort(),
  };
}

/**
 * Lê organizações acessíveis, sites, levantamentos e o resumo dos arquivos de cada
 * levantamento. `fileCache` (surveyId → resumo) evita reler levantamentos antigos a cada
 * coleta; levantamentos dos últimos 3 dias são sempre relidos (o processamento pode
 * ainda estar gerando produtos). Organizações sem permissão entram em `deniedOrganizations`.
 */
export async function collectPropeller(client, { onProgress = () => {}, fileCache = new Map(), now = Date.now } = {}) {
  const orgs = await client.list('/organizations', { mode: 'cursor' });
  const industries = await client.list('/industries').catch(() => []);
  const industryName = new Map(industries.map((item) => [item.id, item.name]));
  const organizations = [];
  const deniedOrganizations = [];

  for (const org of orgs) {
    const prefix = `/organizations/${encodeURIComponent(org.id)}`;
    let sites;
    try {
      sites = await client.list(`${prefix}/sites`);
    } catch (error) {
      if (error instanceof PropellerError && error.status !== 401) {
        deniedOrganizations.push({ id: org.id, name: org.name });
        continue;
      }
      throw error;
    }
    let done = 0;
    const collected = await Promise.all(
      sites.map(async (site) => {
        const sitePath = `${prefix}/sites/${encodeURIComponent(site.id)}`;
        const [surveys, workspaces] = await Promise.all([
          client.list(`${sitePath}/surveys`, { limit: 500 }),
          client.list(`${sitePath}/workspaces`).catch(() => []),
        ]);
        const withFiles = await Promise.all(
          surveys.map(async (survey) => {
            let files = fileCache.get(survey.id) ?? null;
            if (!files) {
              const list = await client
                .list(`${sitePath}/surveys/${encodeURIComponent(survey.id)}/files`, { limit: 500 })
                .catch(() => null);
              if (list) {
                files = filesSummary(list);
                const reference = Date.parse(survey.date_submitted || survey.date_captured || '') || now();
                if (now() - reference > RECENT_MS) fileCache.set(survey.id, files);
              }
            }
            return {
              id: survey.id,
              name: survey.name,
              captured: survey.date_captured || null,
              submitted: survey.date_submitted || null,
              type: survey.survey_type || null,
              files,
            };
          }),
        );
        onProgress({ organization: org.name, done: ++done, total: sites.length });
        return {
          id: site.id,
          name: site.name,
          industry: industryName.get(idOf(site.industry)) || null,
          dateCreated: site.date_created || null,
          extent: site.geographic_extent?.coordinates || null,
          workspaces: workspaces.length,
          surveys: withFiles,
        };
      }),
    );
    organizations.push({ id: org.id, name: org.name, sites: collected });
  }
  return { collectedAt: new Date(now()).toISOString(), organizations, deniedOrganizations };
}

// ── Regras do painel ──────────────────────────────────────────────────────────
// Status de sites recorrentes pela cadência do próprio site (aprovado em 30/11/2026):
// em dia até 1,5× o intervalo habitual entre voos, atenção até 2×, atrasado depois.
// Pisos de 15/30 dias (faixas aprovadas antes) e tetos de 60/90 dias, para que sites
// voados raramente não fiquem sem alerta.
// Recorrente = voos espalhados por ao menos 30 dias (vários voos na mesma semana são uma
// campanha pontual). Recorrente sem voo há mais de 180 dias = inativo (parou de ser voado).
export const STATUS_RULES = {
  recurringMinSpanDays: 30,
  inactiveDays: 180,
  okFloor: 15,
  okCap: 60,
  attentionFloor: 30,
  attentionCap: 90,
  okFactor: 1.5,
  attentionFactor: 2,
};

// Agrupamento por rodovia/frente a partir do nome do site. A primeira regra que casar vence.
export const GROUP_RULES = [
  { pattern: /\bERM\s*[/-]\s*RJ\b/i, group: () => 'ERM/RJ' },
  { pattern: /\bERM\s*[/-]\s*MG\b/i, group: () => 'ERM/MG' },
  { pattern: /\bSP\s*-?\s*(\d{3})/i, group: (m) => `SP-${m[1]}` },
  { pattern: /\bTH\s*-?\s*\d+/i, group: () => 'Intervenções (TH)' },
  { pattern: /\b(ERM|LOTE\s*-?\s*\d+|SH\s*-?\s*\d+)/i, group: () => 'ERM (sem UF)' },
];

export function siteGroup(name) {
  for (const rule of GROUP_RULES) {
    const match = String(name).match(rule.pattern);
    if (match) return rule.group(match);
  }
  return 'Outros';
}

// Cadastro a revisar: nome provisório ou nome repetido (ignorando aspas, acentos e símbolos).
const PROVISIONAL = /adicionar descri|verificar|\bxx\b|shxx|site vazio|\?/i;
export const normalizeSiteName = (name) =>
  String(name)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

const PRODUCTS = ['orthophoto', 'terrain_dsm', 'terrain_dtm', 'pointcloud', 'gcp'];

// ── Resumo (função pura, testável) ────────────────────────────────────────────
const daysBetween = (from, to) => Math.floor((to - from) / DAY_MS);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function statusLimits(cadenceDays) {
  const r = STATUS_RULES;
  const cadence = cadenceDays ?? 0;
  const ok = clamp(Math.round(cadence * r.okFactor), r.okFloor, r.okCap);
  const attention = Math.max(ok + 1, clamp(Math.round(cadence * r.attentionFactor), r.attentionFloor, r.attentionCap));
  return { ok, attention };
}

export function siteStatus({ flightDays, daysSinceLast, limits }) {
  if (!flightDays) return 'empty';
  if (!limits) return 'single';
  if (daysSinceLast > STATUS_RULES.inactiveDays) return 'inactive';
  if (daysSinceLast <= limits.ok) return 'ok';
  if (daysSinceLast <= limits.attention) return 'attention';
  return 'late';
}

// geographic_extent é um MultiPoint [lon, lat]; o painel usa o retângulo envolvente.
export function extentBounds(coordinates) {
  if (!Array.isArray(coordinates)) return null;
  const points = coordinates.filter(
    (p) =>
      Array.isArray(p) &&
      Number.isFinite(p[0]) &&
      Number.isFinite(p[1]) &&
      Math.abs(p[0]) <= 180 &&
      Math.abs(p[1]) <= 90,
  );
  if (!points.length) return null;
  const lons = points.map((p) => p[0]);
  const lats = points.map((p) => p[1]);
  return { west: Math.min(...lons), south: Math.min(...lats), east: Math.max(...lons), north: Math.max(...lats) };
}

const monthKey = (date) => date.toISOString().slice(0, 7);
const medianOf = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
};
const round1 = (value) => (value == null ? null : Math.round(value * 10) / 10);
const has = (survey, type) => Boolean(survey.files?.types.includes(type));

/**
 * Histórico de um site, do voo mais recente para o mais antigo: tempo do voo até o
 * envio para a Propeller, intervalo desde o voo anterior e produtos gerados.
 */
export function siteHistory(surveys) {
  const ordered = surveys
    .filter((s) => s.captured)
    .sort((a, b) => a.captured.localeCompare(b.captured))
    .map((survey, index, list) => {
      const captured = Date.parse(survey.captured);
      const submitted = survey.submitted ? Date.parse(survey.submitted) : null;
      const previous = index ? Date.parse(list[index - 1].captured) : null;
      return {
        id: survey.id,
        name: survey.name,
        type: survey.type,
        captured: survey.captured,
        submitted: survey.submitted,
        submitHours: submitted != null && submitted >= captured ? round1((submitted - captured) / 3_600_000) : null,
        daysSincePrevious: previous == null ? null : round1((captured - previous) / DAY_MS),
        files: survey.files ? { count: survey.files.count, bytes: survey.files.bytes } : null,
        products: survey.files ? PRODUCTS.filter((type) => has(survey, type)) : null,
      };
    });
  return ordered.reverse();
}

// Levantamentos que entram no indicador de qualidade: com produtos conhecidos e
// processados pela Propeller (PREPROCESSED já chega pronto e não gera os produtos).
function qualityOf(surveys) {
  const base = surveys.filter((s) => s.files?.count && s.type !== 'PREPROCESSED');
  return {
    base: base.length,
    products: Object.fromEntries(PRODUCTS.map((type) => [type, base.filter((s) => has(s, type)).length])),
  };
}

const SEVERITY = { late: 0, attention: 1, ok: 2, inactive: 3, single: 4, empty: 5 };

export function summarizePropeller(raw, now = new Date()) {
  const nowMs = now.getTime();
  const sites = [];
  const allSurveys = [];
  const thirty = nowMs - 30 * DAY_MS;
  const yearAgo = nowMs - 365 * DAY_MS;

  for (const org of raw.organizations) {
    for (const site of org.sites) {
      const captured = site.surveys
        .map((survey) => survey.captured)
        .filter(Boolean)
        .sort();
      const last = captured.at(-1) || null;
      const days = last ? Math.max(0, daysBetween(Date.parse(last), nowMs)) : null;
      const history = siteHistory(site.surveys);
      const flightDays = new Set(captured.map((c) => c.slice(0, 10))).size;
      // Cadência: mediana dos intervalos entre voos em dias distintos (ignora voos no mesmo dia).
      const gaps = history.map((h) => h.daysSincePrevious).filter((d) => d != null && d >= 1);
      const cadenceDays = round1(medianOf(gaps));
      const spanDays = captured.length ? (Date.parse(last) - Date.parse(captured[0])) / DAY_MS : 0;
      const recurring = flightDays >= 2 && spanDays >= STATUS_RULES.recurringMinSpanDays;
      const limits = recurring ? statusLimits(cadenceDays) : null;
      sites.push({
        id: site.id,
        name: site.name,
        group: siteGroup(site.name),
        organization: org.name,
        industry: site.industry,
        dateCreated: site.dateCreated,
        surveys: site.surveys.length,
        flightDays,
        surveysLast30d: site.surveys.filter((s) => s.captured && Date.parse(s.captured) >= thirty).length,
        firstCaptured: captured[0] || null,
        lastCaptured: last,
        daysSinceLast: days,
        status: siteStatus({ flightDays, daysSinceLast: days, limits }),
        limits,
        types: [...new Set(site.surveys.map((s) => s.type).filter(Boolean))].sort(),
        latestFiles: history[0]?.files ?? null,
        totalBytes: site.surveys.reduce((sum, s) => sum + (s.files?.bytes || 0), 0),
        quality: qualityOf(site.surveys),
        workspaces: site.workspaces,
        bounds: extentBounds(site.extent),
        cadenceDays,
        medianSubmitHours: round1(medianOf(history.map((h) => h.submitHours).filter((h) => h != null))),
        history,
      });
      for (const survey of site.surveys) allSurveys.push({ ...survey, siteId: site.id });
    }
  }

  // Cadastros a revisar: nomes provisórios e nomes repetidos.
  const byName = new Map();
  for (const site of sites) {
    const key = normalizeSiteName(site.name);
    byName.set(key, [...(byName.get(key) ?? []), site]);
  }
  const review = sites
    .map((site) => {
      const reasons = [];
      if (PROVISIONAL.test(site.name)) reasons.push('Nome provisório');
      const twins = byName.get(normalizeSiteName(site.name)).filter((other) => other.id !== site.id);
      if (twins.length) reasons.push(`Possível duplicado de: ${twins.map((t) => t.name).join('; ')}`);
      return reasons.length
        ? { id: site.id, name: site.name, group: site.group, surveys: site.surveys, reasons }
        : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));

  // 13 meses: os 12 fechados antes do atual (média) + o mês atual.
  const months = [];
  for (let i = 0; i < 13; i++) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 12 + i, 1));
    months.push({ month: monthKey(date), surveys: 0, sites: new Set() });
  }
  const byMonth = new Map(months.map((m) => [m.month, m]));
  const today = now.getUTCDate();
  const previousKey = months.at(-2).month;
  let previousSamePeriod = 0;
  for (const survey of allSurveys) {
    if (!survey.captured) continue;
    const bucket = byMonth.get(survey.captured.slice(0, 7));
    if (bucket) {
      bucket.surveys++;
      bucket.sites.add(survey.siteId);
    }
    if (survey.captured.startsWith(previousKey) && Number(survey.captured.slice(8, 10)) <= today) previousSamePeriod++;
  }
  const completeMonths = months.slice(0, -1);

  // Tempo do voo até o envio para a Propeller (últimos 90 dias), em horas.
  const ninety = nowMs - 90 * DAY_MS;
  const median = medianOf(
    allSurveys
      .filter((s) => s.captured && s.submitted && Date.parse(s.captured) >= ninety)
      .map((s) => (Date.parse(s.submitted) - Date.parse(s.captured)) / 3_600_000)
      .filter((hours) => hours >= 0),
  );

  // Cobertura por rodovia/frente.
  const groups = new Map();
  for (const site of sites) {
    const g = groups.get(site.group) ?? {
      group: site.group,
      sites: 0,
      withSurveys: 0,
      recurring: 0,
      ok: 0,
      attention: 0,
      late: 0,
      inactive: 0,
      single: 0,
      surveys12m: 0,
      lastCaptured: null,
    };
    g.sites++;
    if (site.status !== 'empty') {
      g.withSurveys++;
      g[site.status]++;
    }
    if (site.limits) g.recurring++;
    g.surveys12m += site.history.filter((h) => Date.parse(h.captured) >= yearAgo).length;
    if (site.lastCaptured && (!g.lastCaptured || site.lastCaptured > g.lastCaptured))
      g.lastCaptured = site.lastCaptured;
    groups.set(site.group, g);
  }

  const withData = sites.filter((s) => s.status !== 'empty');
  const count = (status) => sites.filter((s) => s.status === status).length;

  return {
    collectedAt: raw.collectedAt,
    rules: STATUS_RULES,
    organizations: raw.organizations.map((o) => o.name),
    deniedOrganizations: raw.deniedOrganizations.map((o) => o.name),
    kpis: {
      sitesTotal: sites.length,
      sitesWithSurveys: withData.length,
      sitesEmpty: sites.length - withData.length,
      sitesEmptyOld: sites.filter(
        (s) => s.status === 'empty' && s.dateCreated && Date.parse(s.dateCreated) < nowMs - 90 * DAY_MS,
      ).length,
      sitesRecurring: sites.filter((s) => s.limits).length,
      sitesSingle: count('single'),
      sitesOk: count('ok'),
      sitesAttention: count('attention'),
      sitesLate: count('late'),
      sitesInactive: count('inactive'),
      surveysTotal: allSurveys.length,
      surveysThisMonth: months.at(-1).surveys,
      surveysPrevMonthSamePeriod: previousSamePeriod,
      surveysPrevMonth: months.at(-2).surveys,
      surveysMonthlyAvg: round1(completeMonths.reduce((sum, m) => sum + m.surveys, 0) / completeMonths.length),
      surveysLast30d: allSurveys.filter((s) => s.captured && Date.parse(s.captured) >= thirty).length,
      medianSubmitHours: round1(median),
      totalBytes: allSurveys.reduce((sum, s) => sum + (s.files?.bytes || 0), 0),
      surveysWithoutFiles: allSurveys.filter((s) => !s.files).length,
      quality12m: qualityOf(allSurveys.filter((s) => s.captured && Date.parse(s.captured) >= yearAgo)),
      reviewCount: review.length,
    },
    monthly: months.slice(1).map((m) => ({ month: m.month, surveys: m.surveys, sites: m.sites.size })),
    groups: [...groups.values()].sort(
      (a, b) => b.withSurveys - a.withSurveys || b.sites - a.sites || a.group.localeCompare(b.group, 'pt-BR'),
    ),
    review,
    sites: sites.sort(
      (a, b) =>
        SEVERITY[a.status] - SEVERITY[b.status] ||
        (b.daysSinceLast ?? 0) - (a.daysSinceLast ?? 0) ||
        a.name.localeCompare(b.name, 'pt-BR'),
    ),
  };
}

// ── Geometria dos levantamentos (contorno do voo e pontos de controle) ────────
// Os produtos são baixados pelo servidor a partir dos links temporários da Propeller;
// o navegador recebe só a geometria limpa, nunca o link.
const MAX_GEOMETRY_BYTES = 2_000_000;
const DATA_HOST = /(^|\.)propelleraero\.com$/i;

export function isPropellerDataUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && DATA_HOST.test(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

const validLonLat = (p) =>
  Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const cleanRing = (ring) =>
  Array.isArray(ring) && ring.length >= 4 && ring.every(validLonLat)
    ? ring.map((p) => [round6(p[0]), round6(p[1])])
    : null;
const cleanPolygon = (rings) => {
  if (!Array.isArray(rings)) return null;
  const cleaned = rings.map(cleanRing);
  return cleaned.length && cleaned.every(Boolean) ? cleaned : null;
};

/** Contorno do voo: só Polygon/MultiPolygon em WGS84 (lon, lat). Outros sistemas são descartados. */
export function parseBoundary(geojson) {
  const features =
    geojson?.type === 'FeatureCollection' ? geojson.features : geojson?.type === 'Feature' ? [geojson] : [];
  const polygons = [];
  for (const feature of Array.isArray(features) ? features : []) {
    const geometry = feature?.geometry;
    if (geometry?.type === 'Polygon') {
      const polygon = cleanPolygon(geometry.coordinates);
      if (polygon) polygons.push(polygon);
    } else if (geometry?.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)) {
      for (const rings of geometry.coordinates) {
        const polygon = cleanPolygon(rings);
        if (polygon) polygons.push(polygon);
      }
    }
  }
  return polygons.length ? { type: 'MultiPolygon', coordinates: polygons } : null;
}

/** Pontos de controle/verificação do CZML: nome e posição [lon, lat, altitude]. */
export function parseControlPoints(czml) {
  if (!Array.isArray(czml)) return [];
  return czml
    .map((packet) => {
      const position = packet?.position?.cartographicDegrees;
      if (!validLonLat(position)) return null;
      const altitude = Number.isFinite(position[2]) ? Math.round(position[2] * 1000) / 1000 : null;
      return {
        name: String(packet.name ?? packet.id ?? '').slice(0, 40),
        lon: round6(position[0]),
        lat: round6(position[1]),
        altitude,
      };
    })
    .filter(Boolean)
    .slice(0, 500);
}

// ── Estado em memória (coleta em segundo plano) ───────────────────────────────
export function createPropellerStore({ env = process.env, fetchImpl, now = () => new Date(), log = console } = {}) {
  const config = propellerConfig(env);
  let summary = null;
  let running = null;
  let lastError = null;
  let progress = null;
  let timer = null;
  // siteId → { orgId, surveyIds }: valida pedidos de arquivos contra a última coleta.
  let index = new Map();
  // Resumo de arquivos por levantamento, mantido entre coletas (levantamentos antigos não mudam).
  const surveyFilesCache = new Map();
  const filesCache = createBoundedCache({ max: 200, ttlMs: 10 * 60_000 });
  // Geometria não muda depois de processada: cache longo.
  const geometryCache = createBoundedCache({ max: 500, ttlMs: 12 * 3_600_000 });
  const client = () => createPropellerClient({ token: config.token, base: config.base, fetchImpl });

  async function refresh() {
    if (!config.configured) throw new PropellerError('Integração Propeller não configurada (PROPELLER_TOKEN).', 503);
    if (running) return running;
    running = (async () => {
      const started = Date.now();
      try {
        const raw = await collectPropeller(client(), {
          onProgress: (p) => (progress = p),
          fileCache: surveyFilesCache,
        });
        summary = summarizePropeller(raw, now());
        index = new Map(
          raw.organizations.flatMap((org) =>
            org.sites.map((site) => [site.id, { orgId: org.id, surveyIds: new Set(site.surveys.map((v) => v.id)) }]),
          ),
        );
        lastError = null;
        log.log?.(`[Propeller] Coleta concluída em ${Math.round((Date.now() - started) / 1000)} s.`);
      } catch (error) {
        lastError = error?.message || String(error);
        log.error?.('[Propeller] Falha na coleta:', lastError);
      } finally {
        running = null;
        progress = null;
      }
    })();
    return running;
  }

  // Lista bruta de arquivos (com links temporários): só usada dentro do servidor.
  async function rawSurveyFiles(siteId, surveyId) {
    const entry = index.get(siteId);
    if (!entry || !entry.surveyIds.has(surveyId)) throw new PropellerError('Levantamento não encontrado.', 404);
    const path = `/organizations/${encodeURIComponent(entry.orgId)}/sites/${encodeURIComponent(siteId)}/surveys/${encodeURIComponent(surveyId)}/files`;
    return client().list(path, { limit: 500 });
  }

  async function downloadJson(file) {
    if (!isPropellerDataUrl(file?.url)) throw new PropellerError('Link de arquivo fora da Propeller.', 502);
    if (Number(file.size_bytes) > MAX_GEOMETRY_BYTES) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      // Link pré-assinado: não leva o token e não segue redirecionamentos para outros hosts.
      const response = await (fetchImpl ?? globalThis.fetch)(file.url, { signal: ctrl.signal, redirect: 'error' });
      if (!response.ok) throw new PropellerError(`Download do produto falhou (${response.status}).`, 502);
      const text = await response.text();
      if (text.length > MAX_GEOMETRY_BYTES) return null;
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Contorno do voo e pontos de controle de um levantamento. */
  async function surveyGeometry(siteId, surveyId) {
    const key = `${siteId}/${surveyId}`;
    const cached = geometryCache.get(key);
    if (cached) return cached.value;
    const files = await rawSurveyFiles(siteId, surveyId);
    const boundaryFile = files.find((f) => f.format === 'geojson' && /boundary/i.test(f.name || ''));
    const gcpFile = files.find((f) => f.format === 'czml' && /ground control|checkpoint|gcp/i.test(f.name || ''));
    const [boundary, controlPoints] = await Promise.all([
      boundaryFile ? downloadJson(boundaryFile).then(parseBoundary) : null,
      gcpFile ? downloadJson(gcpFile).then(parseControlPoints) : [],
    ]);
    const geometry = { boundary, controlPoints: controlPoints ?? [], hasControlFile: Boolean(gcpFile) };
    geometryCache.set(key, geometry);
    return geometry;
  }

  // Produtos de um levantamento, lidos na hora (cache de 10 min). Sem URLs: os links da
  // Propeller são temporários e dão acesso direto aos arquivos.
  async function surveyFiles(siteId, surveyId) {
    const key = `${siteId}/${surveyId}`;
    const cached = filesCache.get(key);
    if (cached) return cached.value;
    const files = (await rawSurveyFiles(siteId, surveyId))
      .map((file) => ({
        id: file.id,
        name: file.name,
        type: file.type || 'other',
        format: file.format || null,
        sizeBytes: Number(file.size_bytes) || 0,
      }))
      .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    filesCache.set(key, files);
    return files;
  }

  return {
    config,
    refresh,
    surveyFiles,
    surveyGeometry,
    state() {
      return {
        configured: config.configured,
        running: Boolean(running),
        progress,
        error: lastError,
        summary,
      };
    },
    start() {
      if (!config.configured || timer) return;
      void refresh();
      timer = setInterval(() => void refresh(), config.refreshMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}

export const propellerStore = createPropellerStore();
