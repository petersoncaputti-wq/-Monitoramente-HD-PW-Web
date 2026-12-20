import { apiFetchBasic, buildKartadoUrl } from './kartado.service.mjs';
import { databricksConfigured, query as dbxQuery, reportingStatus, toBrt } from './kartado-databricks.service.mjs';
import { getLabels, label, toSnake } from './kartado-labels.service.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validUuid = (value) => typeof value === 'string' && UUID.test(value);
const idOf = (resource) => resource?.id || resource?.attributes?.uuid;
const attrs = (resource) => resource?.attributes || {};
const relId = (resource, key) => resource?.relationships?.[key]?.data?.id;
const text = (value) => (value == null ? null : String(value));
const https = (value) => {
  try {
    return typeof value === 'string' && new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
};
export class ReportingDetailError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}
function rows(payload) {
  const items = payload?.data?.results || payload?.data || payload?.results;
  if (!Array.isArray(items)) throw new ReportingDetailError('A API retornou uma ficha em formato inválido.');
  return items;
}
function display(value, definition) {
  if (value == null || value === '') return null;
  if (typeof value === 'boolean') return value ? 'Sim' : 'Não';
  const options = definition?.selectOptions?.options || [];
  if (Array.isArray(value))
    return value
      .map((item) => display(item, definition))
      .filter(Boolean)
      .join('; ');
  if (typeof value === 'object')
    return Object.entries(value)
      .map(([key, item]) => `${key}: ${display(item) ?? 'Não informado'}`)
      .join(' · ');
  return text(options.find((option) => String(option.value) === String(value))?.name ?? value);
}
export function formRows(data = {}, schema = {}, metadata = {}) {
  const fields = Array.isArray(schema.fields) ? schema.fields : [];
  const definitions = new Map(fields.filter((f) => typeof f.apiName === 'string').map((f) => [f.apiName, f]));
  // O Databricks grava o formulário em snake_case (tipo_rodovia); a API, pelo apiName (tipoRodovia).
  for (const [apiName, field] of [...definitions])
    if (!definitions.has(toSnake(apiName))) definitions.set(toSnake(apiName), field);
  const keys = [...new Set([...definitions.keys(), ...Object.keys(data)])];
  return keys
    .filter((key) => data[key] != null && data[key] !== '')
    .map((key) => {
      const field = definitions.get(key);
      return {
        key,
        label: field?.displayName || key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' '),
        value: display(data[key], field),
        type: field?.dataType || 'string',
        manual: metadata[key]?.manuallySpecified === true,
      };
    });
}

export function createReportingDetailClient({ read = apiFetchBasic } = {}) {
  return {
    async get(company, uuid) {
      if (!validUuid(company) || !validUuid(uuid))
        throw new ReportingDetailError('Unidade ou apontamento inválido.', 400);
      const warnings = [];
      const list = async (kind, params) =>
        rows(await read(`/${kind}/`, { company, page: '1', page_size: '1', ...params }));
      const lookup = async (kind, id) => {
        if (!id) return null;
        const items = await list(kind, { uuid: id });
        const item = items.find((resource) => idOf(resource) === id);
        if (!item) throw new ReportingDetailError('O recurso vinculado não foi localizado.');
        return item;
      };
      let record;
      try {
        record = await lookup('Reporting', uuid);
      } catch (error) {
        const status = error.httpStatus;
        if (status === 401 || status === 403)
          throw new ReportingDetailError('A conta da integração não tem acesso a este apontamento.', 403);
        if (status === 404) throw new ReportingDetailError('Apontamento não encontrado.', 404);
        if (error instanceof ReportingDetailError) throw error;
        throw new ReportingDetailError('Não foi possível consultar a ficha do apontamento.');
      }
      if (!record || relId(record, 'company') !== company)
        throw new ReportingDetailError('O apontamento não pertence à unidade selecionada.', 404);
      const optional = async (label, kind, id) => {
        try {
          return await lookup(kind, id);
        } catch {
          warnings.push(`Não foi possível consultar ${label}.`);
          return null;
        }
      };
      const [co, firm, occurrence, status, inventory, approval] = await Promise.all([
        optional('os dados da unidade', 'Company', company),
        optional('a equipe', 'Firm', relId(record, 'firm')),
        optional('a classe e o formulário', 'OccurrenceType', relId(record, 'occurrenceType')),
        optional('o status', 'ServiceOrderActionStatus', relId(record, 'status')),
        optional('o inventário vinculado', 'Inventory', relId(record, 'parent')),
        optional('a aprovação', 'ApprovalStep', relId(record, 'approvalStep')),
      ]);
      const a = attrs(record),
        companyData = attrs(co),
        inventoryData = attrs(inventory);
      const companyFields = companyData.customOptions?.reporting?.fields || {};
      const invFields = companyData.customOptions?.inventory?.fields || companyFields;
      const location = (values, definitions) => ({
        rodovia: text(values.roadName),
        km: values.km ?? null,
        kmFinal: values.endKm ?? null,
        sentido: display(values.direction, definitions.direction),
        faixa: display(values.lane, definitions.lane),
        lote: display(values.lot, definitions.lot),
        municipio: text(values.city),
        coordinates:
          values.point?.type === 'Point' &&
          Array.isArray(values.point.coordinates) &&
          values.point.coordinates.length >= 2 &&
          values.point.coordinates.slice(0, 2).every(Number.isFinite) &&
          Math.abs(values.point.coordinates[0]) <= 180 &&
          Math.abs(values.point.coordinates[1]) <= 90
            ? values.point.coordinates.slice(0, 2)
            : null,
      });
      let linkedClass = null;
      if (inventory)
        linkedClass = await optional('a classe do inventário', 'OccurrenceType', relId(inventory, 'occurrenceType'));
      return {
        success: true,
        uuid,
        companyUuid: company,
        numero: text(a.number),
        unidade: text(companyData.name),
        equipe: text(attrs(firm).name),
        classe: text(attrs(occurrence).name),
        status: text(attrs(status).name),
        aprovacao: text(attrs(approval).name),
        natureza: display(a.occurrenceKind, companyFields.occurrenceKind),
        encontradoEm: text(a.foundAt),
        criadoEm: text(a.createdAt),
        executadoEm: text(a.executedAt),
        prazo: text(a.dueAt),
        atualizadoEm: text(a.updatedAt),
        localizacao: location(a, companyFields),
        campos: formRows(a.formData, attrs(occurrence).formFields, a.formMetadata),
        inventario: inventory
          ? {
              uuid: idOf(inventory),
              numero: text(inventoryData.number),
              classe: text(attrs(linkedClass).name),
              encontradoEm: text(inventoryData.foundAt),
              ...location(inventoryData, invFields),
            }
          : null,
        totalArquivos: a.fileCount ?? record.relationships?.reportingFiles?.meta?.count ?? 0,
        avisos: warnings,
      };
    },
    async files(company, uuid, page = 1) {
      // Confere o vínculo à unidade antes de buscar arquivos, inclusive em acesso direto.
      if (!validUuid(company) || !validUuid(uuid) || !Number.isInteger(page) || page < 1 || page > 10000)
        throw new ReportingDetailError('Consulta de arquivos inválida.', 400);
      const record = rows(await read('/Reporting/', { company, uuid, page: '1', page_size: '1' })).find(
        (item) => idOf(item) === uuid,
      );
      if (!record || relId(record, 'company') !== company)
        throw new ReportingDetailError('Apontamento não encontrado nesta unidade.', 404);
      const payload = await read('/ReportingFile/', { company, reporting: uuid, page: String(page), page_size: '20' });
      const items = rows(payload);
      if (items.some((file) => relId(file, 'reporting') !== uuid))
        throw new ReportingDetailError('A API retornou arquivos de outro apontamento.');
      const total = payload.meta?.pagination?.count ?? payload.data?.meta?.pagination?.count ?? items.length;
      if (!Number.isSafeInteger(total) || total < items.length)
        throw new ReportingDetailError('A API retornou uma paginação de arquivos inválida.');
      return {
        success: true,
        pagina: page,
        total,
        totalPaginas: Math.max(1, Math.ceil(total / 20)),
        arquivos: items.map((file) => {
          const a = attrs(file);
          return {
            uuid: idOf(file),
            descricao: text(a.description),
            url: https(a.upload) || https(a.uploadUrl),
            imagem: a.uploadExt === 'IMAGE',
            tipo: text(a.kind),
            data: text(a.datetime || a.uploadedAt),
          };
        }),
      };
    },
  };
}

// ── Databricks ───────────────────────────────────────────────────────────────
// A ficha vem de production.silver.apontamentos; as fotos, de silver.imagens.
// Sentido, faixa, lote, natureza e os campos do formulário vêm como códigos; os nomes
// vêm do dicionário da API (kartado-labels, cache de 24 h). Só há fotos, sem outros anexos.
const KINDS = { 2: 'Inventário', 90: 'Monitoração' };
const DETAIL_COLUMNS = `uuid_reportings, number_reportings, company_id_reportings, road_name_reportings,
  km_reportings, end_km_reportings, direction_reportings, lane_reportings, lot_reportings,
  form_data_reportings, parent_id_reportings, occurrence_kind_occurrence, uuid_occurrence, name_occurrence, name_firm,
  name_subcompany, name_service_order, name_record_menu, first_name_user, last_name_user,
  uuid_work_plan, number_work_plan, title_work_plan, start_date_work_plan, end_date_work_plan, progress_work_plan,
  name_approval_step, found_at_reportings, created_at_reportings, executed_at_reportings, due_at_reportings,
  updated_at_reportings, latitude_reportings, longitude_reportings`;
const numberOrNull = (value) => (value == null || value === '' ? null : Number(value));
// silver.rdo guarda a data como texto "dd-MM-yyyy".
export const rdoDate = (value) => {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(value || ''));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : text(value);
};

function dbxLocation(row, labels) {
  const lon = numberOrNull(row.longitude_reportings);
  const lat = numberOrNull(row.latitude_reportings);
  return {
    rodovia: text(row.road_name_reportings),
    km: numberOrNull(row.km_reportings),
    kmFinal: numberOrNull(row.end_km_reportings),
    sentido: label(labels?.direction, row.direction_reportings),
    faixa: label(labels?.lane, row.lane_reportings),
    lote: label(labels?.lot, row.lot_reportings),
    municipio: null,
    coordinates:
      Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90 && (lon || lat)
        ? [lon, lat]
        : null,
  };
}

function parseForm(value) {
  try {
    const data = JSON.parse(value || '{}');
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

// O link de foto do Databricks aponta para a API da Kartado e exige login: o navegador
// abre por /arquivos/:file/abrir, que confere o vínculo e redireciona para o S3.
const photoUrl = (company, uuid, file, canOpen) =>
  canOpen
    ? `/api/kartado-reporting-details/${uuid}/arquivos/${file}/abrir?company=${encodeURIComponent(company)}`
    : null;

export function createDatabricksDetailClient({
  run = dbxQuery,
  env = process.env,
  fetchImpl = fetch,
  labelsFor = (company) => getLabels(company, { env }),
} = {}) {
  const canOpenPhotos = () => Boolean(env.KARTADO_USERNAME && env.KARTADO_PASSWORD);
  async function record(company, uuid) {
    if (!validUuid(company) || !validUuid(uuid))
      throw new ReportingDetailError('Unidade ou apontamento inválido.', 400);
    let rows;
    try {
      rows = await run(
        company,
        `SELECT ${DETAIL_COLUMNS} FROM production.silver.apontamentos WHERE uuid_reportings = :uuid LIMIT 1`,
        { uuid },
      );
    } catch (error) {
      if (error?.httpStatus === 404) throw new ReportingDetailError(error.message, 404);
      throw new ReportingDetailError('Não foi possível consultar a ficha do apontamento.');
    }
    const row = rows[0];
    if (!row || String(row.company_id_reportings).toLowerCase() !== company.toLowerCase())
      throw new ReportingDetailError('Apontamento não encontrado nesta unidade.', 404);
    return row;
  }
  return {
    async get(company, uuid) {
      const row = await record(company, uuid);
      const warnings = [];
      const optional = async (label, sql, params) => {
        try {
          return await run(company, sql, params);
        } catch {
          warnings.push(`Não foi possível consultar ${label}.`);
          return [];
        }
      };
      const [unit, files, parent, labels, transitions, rdos] = await Promise.all([
        optional('os dados da unidade', 'SELECT nome FROM production.silver.unidades'),
        optional(
          'a quantidade de arquivos',
          'SELECT COUNT(*) AS total FROM production.silver.imagens WHERE reporting_id = :uuid',
          { uuid },
        ),
        row.parent_id_reportings
          ? optional(
              'o inventário vinculado',
              `SELECT ${DETAIL_COLUMNS} FROM production.silver.apontamentos WHERE uuid_reportings = :parent LIMIT 1`,
              { parent: row.parent_id_reportings },
            )
          : [],
        labelsFor(company),
        // Histórico de aprovação: o uuid da transição é o do apontamento.
        optional(
          'o histórico de aprovação',
          `SELECT initial_approval_step_name AS de, final_approval_step_name AS para, transition_date
           FROM production.gold.reportings_approval_transitions WHERE uuid = :uuid
           ORDER BY transition_date LIMIT 100`,
          { uuid },
        ),
        optional(
          'os RDOs vinculados',
          `SELECT r.uuid, r.number, r.date, r.firm, r.approval_step
           FROM production.silver.rdo_reporting_relationship x
           JOIN production.silver.rdo r ON r.uuid = x.mdruuid
           WHERE x.reporting_id = :uuid ORDER BY r.created_at DESC LIMIT 50`,
          { uuid },
        ),
      ]);
      const inventory = parent[0];
      const kind = row.occurrence_kind_occurrence;
      return {
        success: true,
        uuid,
        companyUuid: company,
        numero: text(row.number_reportings),
        unidade: text(unit[0]?.nome),
        equipe: text(row.name_firm),
        subempreiteira: text(row.name_subcompany),
        menu: text(row.name_record_menu),
        criadoPor: [row.first_name_user, row.last_name_user].filter(Boolean).join(' ') || null,
        classe: text(row.name_occurrence),
        status: reportingStatus(row.name_service_order, row.executed_at_reportings),
        aprovacao: text(row.name_approval_step),
        natureza: kind ? (labels?.occurrenceKind?.get(String(kind)) ?? KINDS[kind] ?? `Código ${kind}`) : null,
        encontradoEm: toBrt(row.found_at_reportings),
        criadoEm: toBrt(row.created_at_reportings),
        executadoEm: toBrt(row.executed_at_reportings),
        prazo: toBrt(row.due_at_reportings),
        atualizadoEm: toBrt(row.updated_at_reportings),
        localizacao: dbxLocation(row, labels),
        campos: formRows(
          parseForm(row.form_data_reportings),
          labels?.forms?.get(String(row.uuid_occurrence || '').toLowerCase()),
        ),
        inventario: inventory
          ? {
              uuid: inventory.uuid_reportings,
              numero: text(inventory.number_reportings),
              classe: text(inventory.name_occurrence),
              encontradoEm: toBrt(inventory.found_at_reportings),
              ...dbxLocation(inventory, labels),
            }
          : null,
        programacao: row.uuid_work_plan
          ? {
              uuid: row.uuid_work_plan,
              numero: text(row.number_work_plan),
              titulo: text(row.title_work_plan),
              inicio: toBrt(row.start_date_work_plan),
              fim: toBrt(row.end_date_work_plan),
              progresso:
                numberOrNull(row.progress_work_plan) === null
                  ? null
                  : Math.round(numberOrNull(row.progress_work_plan) * 100),
            }
          : null,
        historicoAprovacao: transitions.map((t) => ({
          de: text(t.de),
          para: text(t.para),
          data: toBrt(t.transition_date),
        })),
        rdos: rdos.map((r) => ({
          uuid: r.uuid,
          numero: text(r.number),
          data: rdoDate(r.date),
          equipe: text(r.firm),
          aprovacao: text(r.approval_step),
        })),
        totalArquivos: Number(files[0]?.total || 0),
        avisos: canOpenPhotos()
          ? warnings
          : [...warnings, 'As fotos não podem ser abertas sem a conta da API Kartado.'],
      };
    },
    async files(company, uuid, page = 1) {
      if (!validUuid(company) || !validUuid(uuid) || !Number.isInteger(page) || page < 1 || page > 10000)
        throw new ReportingDetailError('Consulta de arquivos inválida.', 400);
      await record(company, uuid);
      const rows = await run(
        company,
        `SELECT uuid, kind, description, datetime, COUNT(*) OVER () AS total
         FROM production.silver.imagens WHERE reporting_id = :uuid
         ORDER BY datetime, uuid LIMIT 20 OFFSET ${(page - 1) * 20}`,
        { uuid },
      );
      // Página além do fim: o total vem de uma contagem à parte.
      const total = rows.length
        ? Number(rows[0].total)
        : Number(
            (
              await run(company, 'SELECT COUNT(*) AS total FROM production.silver.imagens WHERE reporting_id = :uuid', {
                uuid,
              })
            )[0]?.total || 0,
          );
      return {
        success: true,
        pagina: page,
        total,
        totalPaginas: Math.max(1, Math.ceil(total / 20)),
        arquivos: rows.map((file) => ({
          uuid: file.uuid,
          descricao: text(file.description),
          url: photoUrl(company, uuid, file.uuid, canOpenPhotos()),
          imagem: true,
          // "kind" às vezes traz JSON de compartilhamento em vez de Antes/Durante/Depois.
          tipo: file.kind && !String(file.kind).startsWith('{') ? text(file.kind) : null,
          data: toBrt(file.datetime),
        })),
      };
    },
    /** Endereço temporário (S3) da foto, conferindo que ela pertence ao apontamento e à unidade. */
    async photo(company, uuid, file) {
      if (!validUuid(company) || !validUuid(uuid) || !validUuid(file))
        throw new ReportingDetailError('Arquivo inválido.', 400);
      if (!canOpenPhotos()) throw new ReportingDetailError('As fotos exigem a conta da API Kartado.', 503);
      // Uma consulta confere foto → apontamento → unidade e devolve o link.
      const rows = await run(
        company,
        `SELECT i.link FROM production.silver.imagens i
         JOIN production.silver.apontamentos a ON a.uuid_reportings = i.reporting_id
         WHERE i.uuid = :file AND i.reporting_id = :uuid AND lower(a.company_id_reportings) = lower(:company)
         LIMIT 1`,
        { file, uuid, company },
      );
      const base = (env.KARTADO_API_URL || 'https://api.kartado.com.br').replace(/\/$/, '');
      let link;
      try {
        const parsed = new URL(rows[0]?.link || '');
        // Só segue links da própria API (mesma origem configurada) para o arquivo pedido.
        if (parsed.origin !== new URL(base).origin) throw new Error('outra origem');
        if (!parsed.pathname.startsWith(`/ReportingFile/${file}/`)) throw new Error('arquivo diferente');
        link = buildKartadoUrl(base, parsed.pathname, parsed.search);
      } catch {
        throw new ReportingDetailError('Foto não encontrada neste apontamento.', 404);
      }
      const response = await fetchImpl(link, {
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
        headers: {
          Authorization: `Basic ${Buffer.from(`${env.KARTADO_USERNAME}:${env.KARTADO_PASSWORD}`).toString('base64')}`,
        },
      });
      const target = https(response.headers.get('location'));
      if (response.status < 300 || response.status >= 400 || !target)
        throw new ReportingDetailError('A Kartado não liberou a foto no momento.');
      return target;
    },
  };
}

/** Fonte da ficha: Databricks quando configurado; senão, a API. */
export function createDetailClient(env = process.env) {
  return databricksConfigured(env) ? createDatabricksDetailClient({ env }) : createReportingDetailClient();
}
