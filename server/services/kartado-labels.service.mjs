/**
 * Nomes dos códigos do Kartado (sentido, faixa, lote, natureza, origem e opções
 * dos formulários). O Databricks só traz os códigos; os nomes ficam no cadastro
 * da concessão e dos tipos de apontamento, lidos pela mesma conta da API usada
 * para abrir as fotos.
 *
 * Cache de 24 h por concessão. Se a API falhar ou demorar, devolve o dicionário
 * vazio e a tela mostra o código — a API nunca derruba o painel.
 */

import { apiFetchBasic } from './kartado.service.mjs';

const TTL_MS = 24 * 3_600_000;
const FAILURE_TTL_MS = 10 * 60_000;
const WAIT_MS = 12_000; // quanto uma tela espera pela 1ª carga; depois segue com códigos
const MAX_TYPE_PAGES = 10; // 100 tipos por página

const EMPTY = Object.freeze({
  direction: new Map(),
  lane: new Map(),
  lot: new Map(),
  occurrenceKind: new Map(),
  origin: new Map(),
  forms: new Map(),
});

const cache = new Map(); // companyUuid → { value, expiresAt }
const inflight = new Map(); // companyUuid → Promise

const items = (payload) => payload?.data?.results || payload?.data || payload?.results || [];
const attrs = (item) => item?.attributes || item || {};

function optionMap(definition) {
  const map = new Map();
  for (const option of definition?.selectOptions?.options || []) {
    if (option?.value != null && typeof option.name === 'string') map.set(String(option.value), option.name);
  }
  return map;
}

export const toSnake = (name) =>
  String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();

async function fetchLabels(companyUuid, read) {
  const [companyPayload, ...typePages] = await Promise.all([
    read('/Company/', { uuid: companyUuid, page: '1', page_size: '1' }),
    read('/OccurrenceType/', { company: companyUuid, page: '1', page_size: '100' }),
  ]);
  const company = items(companyPayload).find((item) => (item.id || attrs(item).uuid) === companyUuid);
  if (!company) throw new Error('concessão não encontrada na API');
  const count = typePages[0]?.meta?.pagination?.count ?? typePages[0]?.data?.meta?.pagination?.count ?? 0;
  const more = Math.min(Math.ceil((Number(count) || 0) / 100), MAX_TYPE_PAGES);
  const rest = Array.from({ length: Math.max(0, more - 1) }, (_, i) =>
    read('/OccurrenceType/', { company: companyUuid, page: String(i + 2), page_size: '100' }),
  );
  typePages.push(...(await Promise.all(rest)));

  const fields = attrs(company).customOptions?.reporting?.fields || {};
  const forms = new Map();
  const origin = new Map();
  for (const type of typePages.flatMap(items)) {
    const id = type.id || attrs(type).uuid;
    const formFields = attrs(type).formFields?.fields;
    if (!id || !Array.isArray(formFields)) continue;
    forms.set(String(id).toLowerCase(), { fields: formFields });
    for (const field of formFields)
      if (field?.apiName === 'origem')
        for (const [code, name] of optionMap(field)) if (!origin.has(code)) origin.set(code, name);
  }
  return {
    direction: optionMap(fields.direction),
    lane: optionMap(fields.lane),
    lot: optionMap(fields.lot),
    occurrenceKind: optionMap(fields.occurrenceKind),
    origin,
    forms,
  };
}

/** Dicionário da concessão (ou vazio, se a API não responder a tempo). */
export async function getLabels(companyUuid, { env = process.env, read = apiFetchBasic, waitMs = WAIT_MS } = {}) {
  const key = String(companyUuid || '').toLowerCase();
  if (!key || !env.KARTADO_USERNAME || !env.KARTADO_PASSWORD) return EMPTY;
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;

  let pending = inflight.get(key);
  if (!pending) {
    pending = fetchLabels(key, (path, params) => read(path, params, env))
      .then((value) => {
        cache.set(key, { value, expiresAt: Date.now() + TTL_MS });
        return value;
      })
      .catch((error) => {
        console.warn(`[Kartado] nomes dos códigos indisponíveis (${key}): ${error?.message || error?.httpStatus}`);
        // Mantém o último dicionário bom, se houver; senão códigos por 10 min.
        const value = hit?.value || EMPTY;
        cache.set(key, { value, expiresAt: Date.now() + FAILURE_TTL_MS });
        return value;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  // Se a 1ª carga demorar, esta tela segue com o último dicionário (ou códigos); o cache fica pronto.
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(hit?.value || EMPTY), waitMs);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Nome do código; sem nome conhecido devolve o próprio código. */
export function label(map, code) {
  if (code == null || code === '') return null;
  return map?.get(String(code)) ?? String(code);
}

/** Filtro digitado pelo nome ("Ouvidoria") ou pelo código ("7") → código. */
export function codeFor(map, value) {
  const text = String(value ?? '').trim();
  if (!text || map?.has(text)) return text;
  const wanted = text.toLocaleLowerCase('pt-BR');
  for (const [code, name] of map || []) if (name.toLocaleLowerCase('pt-BR') === wanted) return code;
  return text;
}

/** Só para testes. */
export function clearLabelsCache() {
  cache.clear();
  inflight.clear();
}
