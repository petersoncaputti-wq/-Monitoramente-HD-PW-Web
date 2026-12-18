import { apiFetchBasic } from './kartado.service.mjs';
import { ReportingDetailError } from './kartado-reporting-detail.service.mjs';
import { query as dbxQuery, reportingStatus } from './kartado-databricks.service.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function rows(payload) {
  const items = payload?.data?.results || payload?.data;
  if (!Array.isArray(items)) throw new ReportingDetailError('Resposta inválida na consulta do mapa.');
  return items;
}
function validDate(value) {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
export function mapParams(query, { maxPage = 100 } = {}) {
  const { company, from, to } = query;
  const classe = query.classe ?? '';
  const page = query.page || '1';
  const allHistory = query.period === 'all';
  if (
    typeof classe !== 'string' ||
    classe.length > 300 ||
    typeof company !== 'string' ||
    !UUID.test(company) ||
    (allHistory
      ? from !== '' || to !== ''
      : !validDate(from) || !validDate(to) || from > to || Date.parse(to) - Date.parse(from) > 365 * 86400000) ||
    typeof page !== 'string' ||
    !/^\d+$/.test(page) ||
    Number(page) < 1 ||
    Number(page) > maxPage
  ) {
    throw new ReportingDetailError('Informe unidade, período de até 366 dias e página válidos.', 400);
  }
  return { company, from, to, classe, allHistory, page: Number(page) };
}

export function createReportingMapClient({ read = apiFetchBasic } = {}) {
  const catalogs = new Map();
  async function catalog(company) {
    const saved = catalogs.get(company);
    if (saved && saved.expires > Date.now()) return saved.promise;
    const promise = Promise.all(
      ['OccurrenceType', 'ServiceOrderActionStatus'].map(async (kind) => {
        const names = new Map();
        try {
          let expected = 0,
            pages = 1,
            partial = false;
          for (let page = 1; page <= Math.min(pages, 20); page++) {
            const payload = await read(`/${kind}/`, {
              company,
              page: String(page),
              page_size: '1000',
              [`fields[${kind}]`]: 'uuid,name',
            });
            const items = rows(payload);
            const meta = payload.meta?.pagination || payload.data?.meta?.pagination;
            if (page === 1) {
              expected = meta?.count ?? items.length;
              pages = Math.max(1, meta?.pages ?? Math.ceil(expected / Math.max(1, items.length)));
              if (!Number.isSafeInteger(expected) || expected < items.length || !Number.isSafeInteger(pages))
                throw new Error('Catálogo inválido');
            } else if (meta && (meta.count !== expected || Math.max(1, meta.pages) !== pages)) partial = true;
            for (const item of items) {
              if (
                typeof item.id === 'string' &&
                typeof item.attributes?.name === 'string' &&
                item.attributes.name.trim()
              )
                names.set(item.id, item.attributes.name.trim());
              else partial = true;
            }
          }
          return { names, partial: partial || pages > 20 || names.size < expected };
        } catch {
          return { names, partial: true };
        }
      }),
    );
    catalogs.set(company, { expires: Date.now() + 300000, promise });
    if (catalogs.size > 20) catalogs.delete(catalogs.keys().next().value);
    return promise;
  }
  return {
    // A coleta da base do mapa usa páginas maiores e percorre todas as páginas.
    async page(query, { pageSize = 200, maxPage = 100 } = {}) {
      const params = mapParams(query, { maxPage });
      const [classes, statuses] = await catalog(params.company);
      const classIds = [...classes.names].filter(([, name]) => name === params.classe).map(([id]) => id);
      if (params.classe && !classIds.length)
        throw new ReportingDetailError(
          'Classe não localizada no catálogo da unidade. Atualize o mapa e selecione novamente.',
          400,
        );
      const payload = await read('/Reporting/', {
        company: params.company,
        page: String(params.page),
        page_size: String(pageSize),
        occurrence_kind: '90',
        ...(params.classe ? { occurrence_type: classIds.join(',') } : {}),
        ...(params.allHistory ? {} : { found_at_after: params.from, found_at_before: params.to }),
        ordering: 'uuid',
        'fields[Reporting]': 'uuid,number,point,road_name,km,found_at,status,occurrence_type,company',
      });
      const items = rows(payload);
      const meta = payload.meta?.pagination || payload.data?.meta?.pagination;
      if (
        !Number.isSafeInteger(meta?.count) ||
        meta.count < items.length ||
        !Number.isSafeInteger(meta.pages) ||
        meta.pages < 0
      )
        throw new ReportingDetailError('Paginação inválida na consulta do mapa.');
      const points = items.map((item) => {
        const a = item.attributes || {};
        if (params.classe && !classIds.includes(item.relationships?.occurrenceType?.data?.id))
          throw new ReportingDetailError('A origem retornou apontamentos de outra classe.');
        if (!UUID.test(item.id || '') || item.relationships?.company?.data?.id !== params.company)
          throw new ReportingDetailError('O mapa recebeu um registro de outra unidade ou sem identificação.');
        const found = typeof a.foundAt === 'string' ? a.foundAt.slice(0, 10) : null;
        if (!params.allHistory && (!found || found < params.from || found > params.to))
          throw new ReportingDetailError('A origem retornou registros fora do período solicitado.');
        const point = a.point?.type === 'Point' ? a.point.coordinates : null;
        const valid =
          Array.isArray(point) &&
          point.length >= 2 &&
          point.slice(0, 2).every(Number.isFinite) &&
          Math.abs(point[0]) <= 180 &&
          Math.abs(point[1]) <= 85.05112878;
        return {
          uuid: item.id,
          numero: a.number || null,
          rodovia: a.roadName || null,
          km: a.km ?? null,
          encontradoEm: found,
          classe: classes.names.get(item.relationships?.occurrenceType?.data?.id) || 'Classe não identificada',
          status: statuses.names.get(item.relationships?.status?.data?.id) || 'Status não identificado',
          coordinates: valid ? point.slice(0, 2) : null,
        };
      });
      return {
        success: true,
        company: params.company,
        pagina: params.page,
        total: meta.count,
        paginas: Math.max(1, meta.pages),
        classes:
          params.page === 1 ? [...new Set(classes.names.values())].sort((a, b) => a.localeCompare(b, 'pt-BR')) : [],
        items: points,
        avisos:
          classes.partial || statuses.partial ? ['Alguns nomes de classe ou status não puderam ser resolvidos.'] : [],
      };
    },
  };
}

// ── Databricks ───────────────────────────────────────────────────────────────
// Mesmo contrato de page() acima, lendo production.silver.apontamentos (monitoração, '90').
// Status: name_service_order (status real); sem ele, "Executado" quando há data de execução.
export const DATABRICKS_MAP_PAGE_SIZE = 20000;
// A coleta roda em segundo plano: espera o warehouse mais do que as telas.
const MAP_TIMEOUT_MS = 120_000;
const LOCAL_DAY = "CAST(to_date(from_utc_timestamp(found_at_reportings, 'America/Sao_Paulo')) AS STRING)";

export function createDatabricksMapClient({ run = dbxQuery, pageSize = DATABRICKS_MAP_PAGE_SIZE } = {}) {
  return {
    async page(query, { maxPage = 100 } = {}) {
      const params = mapParams(query, { maxPage });
      const where = ["occurrence_kind_occurrence = '90'"];
      const values = {};
      if (params.classe) {
        where.push('name_occurrence = :classe');
        values.classe = params.classe;
      }
      if (!params.allHistory) {
        where.push(`${LOCAL_DAY} BETWEEN :inicio AND :fim`);
        values.inicio = params.from;
        values.fim = params.to;
      }
      const filter = `FROM production.silver.apontamentos WHERE ${where.join(' AND ')}`;
      // O total só é calculado na 1ª página: a coleta lê o número de páginas dela.
      const [rows, count] = await Promise.all([
        run(
          params.company,
          `SELECT uuid_reportings, number_reportings, road_name_reportings, km_reportings, company_id_reportings,
                  ${LOCAL_DAY} AS dia, name_occurrence, name_service_order, executed_at_reportings,
                  longitude_reportings, latitude_reportings
           ${filter}
           ORDER BY uuid_reportings LIMIT ${pageSize} OFFSET ${(params.page - 1) * pageSize}`,
          values,
          { timeoutMs: MAP_TIMEOUT_MS },
        ),
        params.page === 1
          ? run(params.company, `SELECT COUNT(*) AS total ${filter}`, values, { timeoutMs: MAP_TIMEOUT_MS })
          : null,
      ]);
      const items = rows.map((row) => {
        if (
          !UUID.test(row.uuid_reportings || '') ||
          String(row.company_id_reportings).toLowerCase() !== params.company.toLowerCase()
        )
          throw new ReportingDetailError('O mapa recebeu um registro de outra unidade ou sem identificação.');
        const lon = row.longitude_reportings == null ? NaN : Number(row.longitude_reportings);
        const lat = row.latitude_reportings == null ? NaN : Number(row.latitude_reportings);
        const valid =
          Number.isFinite(lon) &&
          Number.isFinite(lat) &&
          (lon || lat) &&
          Math.abs(lon) <= 180 &&
          Math.abs(lat) <= 85.05112878;
        return {
          uuid: row.uuid_reportings,
          numero: row.number_reportings || null,
          rodovia: row.road_name_reportings || null,
          km: row.km_reportings == null ? null : Number(row.km_reportings),
          encontradoEm: row.dia || null,
          classe: row.name_occurrence || 'Classe não identificada',
          status: reportingStatus(row.name_service_order, row.executed_at_reportings),
          coordinates: valid ? [lon, lat] : null,
        };
      });
      const total = count ? Number(count[0]?.total || 0) : null;
      return {
        success: true,
        company: params.company,
        pagina: params.page,
        total,
        paginas: total === null ? null : Math.max(1, Math.ceil(total / pageSize)),
        classes: [],
        items,
        avisos: [],
      };
    },
  };
}
