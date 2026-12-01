// Descoberta da API Propeller — SOMENTE LEITURA (apenas GET).
//
// Objetivo: levantar o que cada token enxerga (organizações, sites, levantamentos,
// equipamentos, uploads...) e o formato real das respostas, para decidir o que
// entra no card de monitoramento.
//
// Uso:
//   1. Em .env.local, defina um ou mais tokens:
//        PROPELLER_TOKEN=...            (obrigatório)
//        PROPELLER_TOKEN_OBRA_X=...     (opcional: outros tokens, um por projeto)
//   2. node scripts/propeller-discovery.mjs
//   3. Leia tmp/propeller-discovery/relatorio.md (pasta ignorada pelo git).
//
// Segurança: nenhum endpoint de escrita é chamado; e-mails, URLs de download e
// tokens são removidos das amostras gravadas.
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

if (existsSync(resolve('.env.local'))) process.loadEnvFile(resolve('.env.local'));

const BASE = (process.env.PROPELLER_API_URL || 'https://api.propelleraero.com/v1').replace(/\/$/, '');
const OUT_DIR = resolve('tmp/propeller-discovery');
const TIMEOUT_MS = 30_000;
const MAX_PAGES = 20; // trava de segurança por listagem
const SURVEY_STALE_DAYS = [7, 15, 30];

const tokens = Object.entries(process.env)
  .filter(([key, value]) => /^PROPELLER_TOKEN(_[A-Z0-9_]+)?$/.test(key) && value?.trim())
  .map(([key, value]) => ({ name: key, token: value.trim().replace(/^Bearer\s+/i, '') }));

if (tokens.length === 0) {
  console.error('Nenhum token encontrado. Defina PROPELLER_TOKEN em .env.local.');
  process.exit(1);
}

// ── HTTP (GET apenas) ─────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(token, path, params = {}) {
  const url = new URL(`${BASE}${path}`);
  if (url.origin !== new URL(BASE).origin) throw new Error(`Caminho fora da origem: ${path}`);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, String(v));

  for (let attempt = 0; attempt < 4; attempt++) {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: ctrl.signal,
      });
      const text = await res.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = { raw: text.slice(0, 300) };
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        const wait = Number(res.headers.get('Retry-After')) * 1000 || 1000 * 2 ** attempt;
        await sleep(wait);
        continue;
      }
      return { status: res.status, body };
    } catch (error) {
      if (attempt === 3)
        return { status: 0, body: { errors: [{ code: 'NETWORK', message: String(error.message || error) }] } };
      await sleep(1000 * 2 ** attempt);
    } finally {
      clearTimeout(tid);
    }
  }
}

const resultsOf = (body) =>
  Array.isArray(body?.results) ? body.results : Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
const errorOf = (r) => r.body?.errors?.map((e) => e.code || e.message).join(', ') || `HTTP ${r.status}`;

// Lista paginada (por página ou por cursor). Retorna { ok, status, items, error, truncated }.
async function list(token, path, { mode = 'page', limit = 100, params = {} } = {}) {
  const items = [];
  let page = 1;
  let cursor;
  for (let i = 0; i < MAX_PAGES; i++) {
    const query = { ...params, limit };
    if (mode === 'page') query.page = page;
    else if (cursor) query.starting_after = cursor;
    const r = await get(token, path, query);
    if (r.status === 404 && r.body?.errors?.some((e) => e.code === 'PAGE_OUT_OF_RANGE')) break;
    if (r.status !== 200) return { ok: false, status: r.status, items, error: errorOf(r) };
    const batch = resultsOf(r.body);
    items.push(...batch);
    const p = r.body?.pagination || {};
    if (mode === 'page') {
      if (batch.length < limit || (p.count != null && items.length >= p.count)) return { ok: true, status: 200, items };
      page++;
    } else {
      if (!p.has_more || !p.next_cursor) return { ok: true, status: 200, items };
      cursor = p.next_cursor;
    }
  }
  return { ok: true, status: 200, items, truncated: true };
}

// ── Amostras e esquema ────────────────────────────────────────────────────────
const SENSITIVE = /(url|email|token|secret|password|capabilities)/i;

function redact(value, depth = 0) {
  if (Array.isArray(value)) return value.slice(0, 3).map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    if (depth > 4) return '{…}';
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SENSITIVE.test(k) ? '[omitido]' : redact(v, depth + 1)]),
    );
  }
  return value;
}

function schemaOf(items) {
  const fields = {};
  for (const item of items.slice(0, 200)) {
    for (const [k, v] of Object.entries(item || {})) {
      const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
      (fields[k] ||= new Set()).add(type);
    }
  }
  return Object.fromEntries(Object.entries(fields).map(([k, s]) => [k, [...s].join('|')]));
}

function countBy(items, key) {
  const out = {};
  for (const it of items) {
    const v = typeof key === 'function' ? key(it) : it?.[key];
    const label = v == null ? '(vazio)' : String(v);
    out[label] = (out[label] || 0) + 1;
  }
  return out;
}

const daysSince = (iso) => (iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000) : null);
const idOf = (ref) => (ref && typeof ref === 'object' ? ref.id : ref);

// ── Descoberta por token ──────────────────────────────────────────────────────
async function discover({ name, token }) {
  const log = (msg) => console.log(`[${name}] ${msg}`);
  const report = { token: name, endpoints: {}, organizations: [] };
  const record = (key, r, extra = {}) => {
    const prev = report.endpoints[key] || { calls: 0, ok: 0, items: 0, errors: {}, schema: {}, sample: null };
    prev.calls++;
    if (r.ok) {
      prev.ok++;
      prev.items += r.items.length;
      if (r.items.length) {
        prev.schema = { ...prev.schema, ...schemaOf(r.items) };
        prev.sample ||= redact(r.items[0]);
      }
      if (r.truncated) prev.truncated = true;
    } else {
      prev.errors[r.error] = (prev.errors[r.error] || 0) + 1;
    }
    report.endpoints[key] = { ...prev, ...extra };
  };

  log('organizações...');
  const orgs = await list(token, '/organizations', { mode: 'cursor' });
  record('GET /organizations', orgs);
  if (!orgs.ok) {
    log(`falhou: ${orgs.error}`);
    return report;
  }

  // Endpoints fora de /organizations (escopo vem do token)
  const pmConfigs = await list(token, '/position_monitoring_configs');
  record('GET /position_monitoring_configs', pmConfigs);
  report.positionMonitoring = { configs: pmConfigs.items.length, byStatus: countBy(pmConfigs.items, 'status') };
  const activeConfig = pmConfigs.items.find((c) => c.status === 'active') || pmConfigs.items[0];
  if (activeConfig) {
    const epochs = await get(token, '/position_monitoring_epochs', {
      position_monitoring_config: activeConfig.id,
      time_after: new Date(Date.now() - 86_400_000).toISOString(),
      time_before: new Date().toISOString(),
      limit: 20,
    });
    record('GET /position_monitoring_epochs', {
      ok: epochs.status === 200,
      items: resultsOf(epochs.body),
      error: errorOf(epochs),
    });
  }

  const industries = await list(token, '/industries');
  record('GET /industries (beta)', industries);
  const industryName = Object.fromEntries(industries.items.map((i) => [i.id, i.name]));

  for (const org of orgs.items) {
    const o = `/organizations/${org.id}`;
    log(`org "${org.name}"`);
    const orgReport = { id: org.id, name: org.name, sites: [] };
    report.organizations.push(orgReport);

    // Recursos da organização
    const [dirtmates, drones, ntrip, uploads, users, teams] = [
      await list(token, `${o}/dirtmates`, { mode: 'cursor' }),
      await list(token, `${o}/drones`, { mode: 'cursor' }),
      await list(token, `${o}/ntrip_caster/mountpoints`, { mode: 'cursor' }),
      await list(token, `${o}/uploads`, {
        limit: 500,
        params: { date_created__gte: new Date(Date.now() - 90 * 86_400_000).toISOString() },
      }),
      await list(token, `${o}/users`, { mode: 'cursor' }),
      await list(token, `${o}/teams`, { mode: 'cursor' }),
    ];
    record('GET {org}/dirtmates (beta)', dirtmates);
    record('GET {org}/drones (beta)', drones);
    record('GET {org}/ntrip_caster/mountpoints (beta)', ntrip);
    record('GET {org}/uploads (beta, 90 dias)', uploads);
    record('GET {org}/users (beta)', { ...users, items: users.items.map(() => ({ id: '[omitido]' })) });
    record('GET {org}/teams (beta)', teams);

    orgReport.dirtmates = {
      total: dirtmates.items.length,
      byHardware: countBy(dirtmates.items, 'hardware_version'),
      offlineOver7d: dirtmates.items.filter((d) => (daysSince(d.date_last_connected) ?? 9999) > 7).length,
      offlineOver30d: dirtmates.items.filter((d) => (daysSince(d.date_last_connected) ?? 9999) > 30).length,
    };
    orgReport.drones = { total: drones.items.length, byModel: countBy(drones.items, (d) => d.model?.name || d.model) };
    orgReport.ntrip = {
      total: ntrip.items.length,
      online: ntrip.items.filter((m) => m.is_server_online).length,
      clients: ntrip.items.reduce((s, m) => s + (m.connected_client_count || 0), 0),
    };
    orgReport.uploads90d = {
      total: uploads.items.length,
      byStatus: countBy(uploads.items, 'status'),
      byType: countBy(uploads.items, 'type'),
    };
    orgReport.users = users.ok ? users.items.length : `erro: ${users.error}`;
    orgReport.teams = teams.ok ? teams.items.length : `erro: ${teams.error}`;

    const sites = await list(token, `${o}/sites`);
    record('GET {org}/sites', sites);

    const weekStart = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const now = new Date().toISOString();

    for (const site of sites.items) {
      const s = `${o}/sites/${site.id}`;
      log(`  site "${site.name}"`);
      const surveys = await list(token, `${s}/surveys`, { limit: 500 });
      record('GET {site}/surveys', surveys);
      const sorted = [...surveys.items].sort((a, b) => String(b.date_captured).localeCompare(String(a.date_captured)));
      const latest = sorted[0];

      let latestFiles = null;
      if (latest) {
        const files = await list(token, `${s}/surveys/${latest.id}/files`, { limit: 500 });
        record('GET {survey}/files', files);
        latestFiles = {
          total: files.items.length,
          byType: countBy(files.items, 'type'),
          totalGB: +(files.items.reduce((sum, f) => sum + (f.size_bytes || 0), 0) / 1e9).toFixed(2),
        };
      }

      const workspaces = await list(token, `${s}/workspaces`);
      record('GET {site}/workspaces', workspaces);
      const machines = await list(token, `${s}/machines`, {
        mode: 'cursor',
        params: { date_start: weekStart, date_end: now },
      });
      record('GET {site}/machines (beta, 7 dias)', machines);
      const categories = await list(token, `${s}/media_categories`);
      record('GET {site}/media_categories (beta)', categories);

      const thisMonth = new Date().toISOString().slice(0, 7);
      orgReport.sites.push({
        id: site.id,
        name: site.name,
        industry: industryName[idOf(site.industry)] || idOf(site.industry) || null,
        dateCreated: site.date_created,
        crs: site.coordinate_reference_system_pointer
          ? `${site.coordinate_reference_system_pointer.horizontal?.authority}:${site.coordinate_reference_system_pointer.horizontal?.id}`
          : null,
        surveys: surveys.ok ? surveys.items.length : `erro: ${surveys.error}`,
        surveysThisMonth: surveys.items.filter((x) => String(x.date_captured).startsWith(thisMonth)).length,
        surveyTypes: countBy(surveys.items, 'survey_type'),
        lastCaptured: latest?.date_captured || null,
        daysSinceLastSurvey: daysSince(latest?.date_captured),
        latestFiles,
        workspaces: workspaces.items.length,
        machines7d: machines.ok
          ? { total: machines.items.length, onSite: machines.items.filter((m) => m.on_site_during_period).length }
          : `erro: ${machines.error}`,
        mediaCategories: categories.ok ? categories.items.length : `erro: ${categories.error}`,
      });
    }
  }
  return report;
}

// ── Relatório ─────────────────────────────────────────────────────────────────
function toMarkdown(reports) {
  const lines = [`# Descoberta da API Propeller`, ``, `Gerado em ${new Date().toISOString()} · base ${BASE}`, ``];

  // Cobertura por token: responde se um token enxerga todos os projetos
  lines.push(`## Cobertura por token`, ``, `| Token | Organizações | Sites |`, `|---|---|---|`);
  for (const r of reports) {
    const sites = r.organizations.reduce((n, o) => n + o.sites.length, 0);
    lines.push(`| ${r.token} | ${r.organizations.map((o) => o.name).join(', ') || '—'} | ${sites} |`);
  }
  lines.push('');

  for (const r of reports) {
    lines.push(`## ${r.token}`, '');
    lines.push(`### Endpoints`, '', `| Endpoint | Chamadas | OK | Itens | Erros |`, `|---|---|---|---|---|`);
    for (const [k, e] of Object.entries(r.endpoints)) {
      const errs = Object.entries(e.errors)
        .map(([c, n]) => `${c} (${n})`)
        .join(', ');
      lines.push(`| ${k} | ${e.calls} | ${e.ok} | ${e.items}${e.truncated ? '+' : ''} | ${errs || '—'} |`);
    }
    lines.push('');
    if (r.positionMonitoring)
      lines.push(
        `Monitoramento GNSS: ${r.positionMonitoring.configs} config(s) ${JSON.stringify(r.positionMonitoring.byStatus)}`,
        '',
      );

    for (const o of r.organizations) {
      lines.push(`### Organização: ${o.name}`, '');
      lines.push(`- DirtMates: ${JSON.stringify(o.dirtmates)}`);
      lines.push(`- Drones: ${JSON.stringify(o.drones)}`);
      lines.push(`- NTRIP: ${JSON.stringify(o.ntrip)}`);
      lines.push(`- Uploads (90 dias, só do dono do token): ${JSON.stringify(o.uploads90d)}`);
      lines.push(`- Usuários: ${o.users} · Equipes: ${o.teams}`, '');
      lines.push(
        `| Site | Setor | Levant. | No mês | Último voo | Dias | Tipos | Arquivos (último) | Workspaces | Máquinas 7d |`,
        `|---|---|---|---|---|---|---|---|---|---|`,
      );
      for (const s of [...o.sites].sort((a, b) => (b.daysSinceLastSurvey ?? 1e9) - (a.daysSinceLastSurvey ?? 1e9))) {
        const flag =
          s.daysSinceLastSurvey == null
            ? ''
            : s.daysSinceLastSurvey > 30
              ? ' 🔴'
              : s.daysSinceLastSurvey > 15
                ? ' 🟡'
                : '';
        lines.push(
          `| ${s.name} | ${s.industry ?? '—'} | ${s.surveys} | ${s.surveysThisMonth} | ${s.lastCaptured?.slice(0, 10) ?? '—'} | ${s.daysSinceLastSurvey ?? '—'}${flag} | ${Object.keys(s.surveyTypes).join(', ') || '—'} | ${s.latestFiles ? `${s.latestFiles.total} (${s.latestFiles.totalGB} GB)` : '—'} | ${s.workspaces} | ${typeof s.machines7d === 'object' ? `${s.machines7d.onSite}/${s.machines7d.total}` : s.machines7d} |`,
        );
      }
      const all = o.sites.filter((s) => s.daysSinceLastSurvey != null);
      lines.push(
        '',
        `Sites sem levantamento há mais de: ${SURVEY_STALE_DAYS.map((d) => `${d}d → ${all.filter((s) => s.daysSinceLastSurvey > d).length}`).join(' · ')}`,
        '',
      );
    }
  }
  return lines.join('\n');
}

const reports = [];
for (const t of tokens) reports.push(await discover(t));

await mkdir(OUT_DIR, { recursive: true });
await writeFile(resolve(OUT_DIR, 'relatorio.md'), toMarkdown(reports));
await writeFile(resolve(OUT_DIR, 'detalhes.json'), JSON.stringify(reports, null, 2));
console.log(`\nPronto: ${resolve(OUT_DIR, 'relatorio.md')}`);
