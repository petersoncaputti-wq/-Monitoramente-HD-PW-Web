// Propeller (levantamentos com drone). O servidor coleta da API pública da Propeller
// em segundo plano e devolve o resumo pronto; o token nunca chega ao navegador.
/**
 * Recorrentes (voos espalhados por 30+ dias): ok/attention/late pela cadência do site;
 * inactive após 180 dias sem voo. Pontual: um dia de voo ou campanha curta.
 */
export type PropellerSiteStatus = 'ok' | 'attention' | 'late' | 'inactive' | 'single' | 'empty';

export interface PropellerBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

export type PropellerProduct = 'orthophoto' | 'terrain_dsm' | 'terrain_dtm' | 'pointcloud' | 'gcp';

export interface PropellerQuality {
  /** Levantamentos processados pela Propeller com produtos conhecidos. */
  base: number;
  products: Record<PropellerProduct, number>;
}

export interface PropellerSite {
  id: string;
  name: string;
  group: string;
  organization: string;
  industry: string | null;
  dateCreated: string | null;
  surveys: number;
  flightDays: number;
  surveysLast30d: number;
  firstCaptured: string | null;
  lastCaptured: string | null;
  daysSinceLast: number | null;
  status: PropellerSiteStatus;
  /** Faixas do site (dias): em dia até `ok`, atenção até `attention`. Só recorrentes. */
  limits: { ok: number; attention: number } | null;
  types: string[];
  latestFiles: { count: number; bytes: number } | null;
  totalBytes: number;
  quality: PropellerQuality;
  workspaces: number;
  bounds: PropellerBounds | null;
  /** Mediana dos dias entre voos (em dias distintos). */
  cadenceDays: number | null;
  medianSubmitHours: number | null;
  /** Levantamentos do mais recente para o mais antigo. */
  history: PropellerSurvey[];
}

export interface PropellerSurvey {
  id: string;
  name: string;
  type: string | null;
  captured: string;
  submitted: string | null;
  /** Horas entre o voo e o envio para a Propeller. */
  submitHours: number | null;
  daysSincePrevious: number | null;
  files: { count: number; bytes: number } | null;
  products: PropellerProduct[] | null;
}

export interface PropellerFile {
  id: string;
  name: string;
  type: string;
  format: string | null;
  sizeBytes: number;
}

export interface PropellerGroup {
  group: string;
  sites: number;
  withSurveys: number;
  recurring: number;
  ok: number;
  attention: number;
  late: number;
  inactive: number;
  single: number;
  surveys12m: number;
  lastCaptured: string | null;
}

export interface PropellerReviewItem {
  id: string;
  name: string;
  group: string;
  surveys: number;
  reasons: string[];
}

export interface PropellerSummary {
  collectedAt: string;
  rules: {
    recurringMinSpanDays: number;
    inactiveDays: number;
    okFloor: number;
    okCap: number;
    attentionFloor: number;
    attentionCap: number;
    okFactor: number;
    attentionFactor: number;
  };
  organizations: string[];
  deniedOrganizations: string[];
  kpis: {
    sitesTotal: number;
    sitesWithSurveys: number;
    sitesEmpty: number;
    sitesEmptyOld: number;
    sitesRecurring: number;
    sitesSingle: number;
    sitesOk: number;
    sitesAttention: number;
    sitesLate: number;
    sitesInactive: number;
    surveysTotal: number;
    surveysThisMonth: number;
    surveysPrevMonthSamePeriod: number;
    surveysPrevMonth: number;
    surveysMonthlyAvg: number | null;
    surveysLast30d: number;
    medianSubmitHours: number | null;
    totalBytes: number;
    surveysWithoutFiles: number;
    quality12m: PropellerQuality;
    reviewCount: number;
  };
  monthly: { month: string; surveys: number; sites: number }[];
  groups: PropellerGroup[];
  review: PropellerReviewItem[];
  sites: PropellerSite[];
}

export interface PropellerState {
  configured: boolean;
  running: boolean;
  progress: { organization: string; done: number; total: number } | null;
  error: string | null;
  summary: PropellerSummary | null;
}

async function call(path: string, method = 'GET'): Promise<PropellerState> {
  const response = await fetch(`/api/propeller/${path}`, {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  const data = (await response.json().catch(() => null)) as (PropellerState & { error?: string }) | null;
  if (!response.ok || !data) throw new Error(data?.error || `Erro HTTP ${response.status}.`);
  return data;
}

export const fetchPropellerState = () => call('resumo');

export async function fetchSurveyFiles(siteId: string, surveyId: string, signal?: AbortSignal) {
  const response = await fetch(
    `/api/propeller/sites/${encodeURIComponent(siteId)}/levantamentos/${encodeURIComponent(surveyId)}/arquivos`,
    { credentials: 'same-origin', headers: { Accept: 'application/json' }, cache: 'no-store', signal },
  );
  const data = (await response.json().catch(() => null)) as { files?: PropellerFile[]; error?: string } | null;
  if (!response.ok || !data?.files) throw new Error(data?.error || `Erro HTTP ${response.status}.`);
  return data.files;
}

export interface PropellerControlPoint {
  name: string;
  lon: number;
  lat: number;
  altitude: number | null;
}

export interface PropellerSurveyGeometry {
  /** Contorno do voo em WGS84 ([lon, lat]); null se a Propeller não gerou o arquivo. */
  boundary: { type: 'MultiPolygon'; coordinates: number[][][][] } | null;
  controlPoints: PropellerControlPoint[];
  /** O levantamento tem arquivo de pontos de controle (GCP/checkpoints). */
  hasControlFile: boolean;
}

export async function fetchSurveyGeometry(siteId: string, surveyId: string, signal?: AbortSignal) {
  const response = await fetch(
    `/api/propeller/sites/${encodeURIComponent(siteId)}/levantamentos/${encodeURIComponent(surveyId)}/geometria`,
    { credentials: 'same-origin', headers: { Accept: 'application/json' }, cache: 'no-store', signal },
  );
  const data = (await response.json().catch(() => null)) as (PropellerSurveyGeometry & { error?: string }) | null;
  if (!response.ok || !data) throw new Error(data?.error || `Erro HTTP ${response.status}.`);
  return { boundary: data.boundary, controlPoints: data.controlPoints, hasControlFile: data.hasControlFile };
}

export const FILE_TYPE_LABELS: Record<string, string> = {
  orthophoto: 'Ortofoto',
  terrain: 'Terreno',
  terrain_dtm: 'Modelo digital do terreno (MDT)',
  terrain_dsm: 'Modelo digital de superfície (MDS)',
  pointcloud: 'Nuvem de pontos',
  contours: 'Curvas de nível',
  shapefile: 'Shapefile',
  '3d_model': 'Modelo 3D',
  report: 'Relatório',
  gcp: 'Pontos de controle (GCP)',
  other: 'Outros',
};

export const SURVEY_TYPE_LABELS: Record<string, string> = {
  PHOTOGRAMMETRY: 'Fotogrametria',
  LIDAR: 'LiDAR',
  POINTCLOUD: 'Nuvem de pontos',
  PREPROCESSED: 'Pré-processado',
};
export const refreshPropeller = () => call('atualizar', 'POST');

export const STATUS_LABELS: Record<PropellerSiteStatus, string> = {
  ok: 'Em dia',
  attention: 'Atenção',
  late: 'Atrasado',
  inactive: 'Inativo',
  single: 'Pontual',
  empty: 'Sem levantamento',
};

export const STATUS_COLORS: Record<PropellerSiteStatus, string> = {
  ok: '#15803d',
  attention: '#d97706',
  late: '#dc2626',
  inactive: '#7c3aed',
  single: '#0284c7',
  empty: '#64748b',
};

export const PRODUCT_LABELS: Record<PropellerProduct, string> = {
  orthophoto: 'Ortofoto',
  terrain_dsm: 'MDS',
  terrain_dtm: 'MDT',
  pointcloud: 'Nuvem de pontos',
  gcp: 'Pontos de controle (GCP)',
};

export function formatHours(hours: number | null) {
  if (hours == null) return '—';
  if (hours < 48) return `${Math.round(hours).toLocaleString('pt-BR')} h`;
  return `${(hours / 24).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} dias`;
}

export function formatPercent(part: number, total: number) {
  if (!total) return '—';
  return `${Math.round((part / total) * 100).toLocaleString('pt-BR')}%`;
}

export function formatBytes(bytes: number) {
  if (!bytes) return '—';
  const gb = bytes / 1e9;
  if (gb >= 1000) return `${(gb / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} TB`;
  if (gb >= 1) return `${gb.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} GB`;
  return `${(bytes / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 0 })} MB`;
}

export function formatDate(iso: string | null) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}
