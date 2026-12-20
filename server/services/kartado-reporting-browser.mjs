import { createHash } from 'node:crypto';
import { brtDay, cachedUnit, query, clearReportingPages } from './kartado-databricks.service.mjs';
import { getLabels, label } from './kartado-labels.service.mjs';

const SIZE = 100;
const fields = {
  origin: 'origem',
  classFilter: 'classe',
  nature: 'natureza',
  status: 'situacao',
  road: 'rodovia',
  section: 'trecho',
};
const fold = (value) =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
function invalid() {
  throw { httpStatus: 400, expose: true, message: 'Verifique os filtros, as datas e a posição da página.' };
}
function parseFilters(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
  const filters = {};
  for (const key of [...Object.keys(fields), 'search', 'from', 'to']) {
    const value = input[key] ?? '';
    if (typeof value !== 'string' || value.length > 512) invalid();
    if (!value) continue;
    if (key === 'from' || key === 'to') {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value
      )
        invalid();
    }
    filters[key] = key === 'search' ? fold(value) : value;
  }
  if (filters.from && filters.to && filters.from > filters.to) invalid();
  return filters;
}

function statement(filters, labels, inventory) {
  const params = {
    directions: JSON.stringify(Object.fromEntries(labels.direction)),
    origins: JSON.stringify(Object.fromEntries(labels.origin)),
    ...(inventory
      ? { natureNames: JSON.stringify(Object.fromEntries(labels.occurrenceKind)) }
      : { natureName: label(labels.occurrenceKind, '90')?.trim() || '90' }),
  };
  const code = 'CAST(occurrence_kind_occurrence AS STRING)';
  const nature = inventory
    ? `coalesce(element_at(from_json(:natureNames,'MAP<STRING,STRING>'),${code}),${code})`
    : ':natureName';
  const condition = inventory ? "coalesce(occurrence_kind_occurrence, '') <> '90'" : "occurrence_kind_occurrence='90'";
  const where = [];
  for (const [key, col] of Object.entries(fields)) {
    if (!filters[key]) continue;
    params[key] = filters[key];
    where.push(`coalesce(nullif(${col},''), 'Não informada') = :${key}`);
  }
  if (filters.from) {
    params.startDay = filters.from;
    where.push('criado >= CAST(:startDay AS DATE)');
  }
  if (filters.to) {
    params.endDay = filters.to;
    where.push('criado <= CAST(:endDay AS DATE)');
  }
  if (filters.search) {
    params.term = filters.search;
    const search = ['numero', 'classe', 'natureza', 'rodovia'].map(
      (col) => `contains(translate(lower(${col}),'áàâãäåéèêëíìîïóòôõöúùûüçñýÿ','aaaaaaeeeeiiiiooooouuuucnyy'), :term)`,
    );
    where.push('(' + search.join(' OR ') + ')');
  }
  // Mesmas datas UTC-03 e traduções do fluxo detalhado. Os nomes dos campos
  // vêm de listas fixas. Os valores, inclusive dicionários, são parâmetros.
  const sql = `WITH raw AS (
 SELECT uuid_reportings AS uuid, CAST(number_reportings AS STRING) AS numero,
   road_name_reportings AS rodovia, ${nature} AS natureza,
   name_occurrence,
   coalesce(nullif(trim(name_service_order),''),CASE WHEN executed_at_reportings IS NULL THEN 'Pendente' ELSE 'Executado' END) AS situacao,
   CAST(direction_reportings AS STRING) AS dir_code,
   get_json_object(form_data_reportings,'$.origem') AS origin_code,
   to_date(created_at_reportings - INTERVAL 3 HOURS) AS criado,
   to_date(due_at_reportings - INTERVAL 3 HOURS) AS vencimento,
   executed_at_reportings IS NOT NULL AS executado
 FROM production.silver.apontamentos WHERE ${condition}
 ), named AS (
 SELECT *, coalesce(nullif(name_occurrence,''),natureza) AS classe, date_format(criado,'yyyy-MM-01') AS mes, coalesce(element_at(from_json(:origins,'MAP<STRING,STRING>'),origin_code),origin_code) AS origem,
 CASE lower(trim(coalesce(element_at(from_json(:directions,'MAP<STRING,STRING>'),dir_code),dir_code)))
 WHEN 'norte' THEN 'Norte' WHEN 'sul' THEN 'Sul' ELSE 'Não identificado' END AS trecho
 FROM raw
 ), filtered AS (SELECT * FROM named ${where.length ? 'WHERE ' + where.join(' AND ') : ''})`;
  return { sql, params, inventory };
}

const dimensions = {
  status: 'situacao',
  classes: 'classe',
  nature: 'natureza',
  road: 'rodovia',
  section: 'trecho',
  origin: 'origem',
};
async function summary(company, base, today) {
  const groups = base.inventory ? { ...dimensions, month: 'mes' } : dimensions;
  const cols = Object.values(groups);
  const rows = await query(
    company,
    `${base.sql}
 SELECT CASE ${Object.entries(groups)
   .map(([key, col]) => `WHEN grouping(${col})=0 THEN '${key}'`)
   .join(' ')} END AS dimension,
 coalesce(${cols.join(',')}) AS valor, count(*) AS n,
 count_if(NOT executado) AS unexecuted,
 count_if(NOT executado AND vencimento < CAST(:today AS DATE)) AS late
 FROM filtered GROUP BY GROUPING SETS (${cols.map((col) => '(' + col + ')').join(',')})`,
    { ...base.params, today },
  );
  const counts = { total: 0, completed: 0, pending: 0, overdue: 0, other: 0, north: 0, south: 0 };
  const buckets = {};
  const options = {};
  for (const key of Object.keys(dimensions)) {
    const values = new Map(),
      choices = new Set();
    for (const row of rows) {
      if (row.dimension !== key) continue;
      const n = Number(row.n);
      const name = row.valor?.trim() || 'Não informado';
      choices.add(row.valor || (key === 'status' ? 'Não informado' : 'Não informada'));
      values.set(name, (values.get(name) || 0) + n);
      if (key === 'status') {
        counts.total += n;
        // A aba de auditoria usa um vocabulário mais restrito que o painel de saúde.
        if (['executado', 'concluido', 'encerrado', 'finalizado'].includes(fold(name))) counts.completed += n;
        else if (['identificado', 'em execucao', 'pendente', 'aberto', 'em andamento'].includes(fold(name))) {
          counts.pending += Number(row.unexecuted);
          counts.overdue += Number(row.late);
        }
      }
    }
    if (key === 'section') {
      counts.north = values.get('Norte') || 0;
      counts.south = values.get('Sul') || 0;
    } else
      options[{ classes: 'classe', nature: 'natureza', road: 'rodovia', origin: 'origem', status: 'status' }[key]] = [
        ...choices,
      ].sort((a, b) => a.localeCompare(b, 'pt-BR'));
    if (key !== 'origin')
      buckets[key] = [...values]
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'pt-BR'));
  }
  counts.other = counts.total - counts.completed - counts.pending;
  const months = rows
    .filter((r) => r.dimension === 'month')
    .map((r) => ({ dataCriacao: r.valor || null, dataExecucao: null, weight: Number(r.n) }));
  return { months, counts, buckets, options, updated: Date.now() };
}
async function block(company, base, cursor) {
  const rows = await query(
    company,
    `${base.sql}
 SELECT uuid,numero,origem,natureza,classe,trecho,rodovia,situacao,vencimento FROM filtered
 ${cursor ? 'WHERE uuid > :cursor' : ''} ORDER BY uuid LIMIT ${SIZE + 1}`,
    cursor ? { ...base.params, cursor } : base.params,
  );
  return {
    items: rows.slice(0, SIZE).map((r) => ({
      uuid: r.uuid,
      numero: r.numero,
      origem: r.origem,
      natureza: r.natureza,
      classe: r.classe,
      trecho: r.trecho,
      rodovia: r.rodovia,
      status: r.situacao,
      dataVencimento: r.vencimento,
    })),
    next: rows.length > SIZE ? rows[SIZE - 1].uuid : null,
  };
}

export async function browseReportings(company, { filters: input, cursor = '', force = false, kind = 'reportings' }) {
  if (!['reportings', 'inventory'].includes(kind)) invalid();
  const inventory = kind === 'inventory';
  const filters = parseFilters(input);
  if (typeof cursor !== 'string' || (cursor && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(cursor)))
    invalid();
  if (force === true && !cursor) await clearReportingPages(company);
  const labels = await getLabels(company);
  const base = statement(filters, labels, inventory);
  const today = brtDay();
  const filtered = Object.keys(filters).length > 0;
  const cacheKey = (source) =>
    createHash('sha256')
      .update(JSON.stringify([kind, today, source.params]))
      .digest('hex');
  const ttl = filters.search ? 120000 : 300000;
  const cached = (key, load, duration = ttl) =>
    cachedUnit(company, key, load, { namespace: 'reportings', ttl: duration });
  const fetchSummary = (source, duration) =>
    cached('summary:' + cacheKey(source), () => summary(company, source, today), duration);
  const [page, stats, all] = await Promise.all([
    cached('page:' + cacheKey(base) + ':' + cursor, () => block(company, base, cursor)),
    cursor ? null : fetchSummary(base, ttl),
    cursor || !filtered ? null : fetchSummary(statement({}, labels, inventory), 300000),
  ]);
  if (cursor) return page;
  return {
    ...page,
    months: stats.months,
    counts: stats.counts,
    buckets: stats.buckets,
    updated: stats.updated,
    options: (all || stats).options,
    total: (all || stats).counts.total,
  };
}
