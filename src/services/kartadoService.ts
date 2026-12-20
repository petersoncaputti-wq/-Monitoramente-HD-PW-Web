export interface KartadoCompany {
  id?: string;
  uuid: string;
  name: string;
}

export interface KartadoUser {
  id?: string;
  fullName?: string;
  username?: string | null;
  email?: string | null;
  isInternal?: boolean;
  isSupervisor?: boolean;
  expirationDate?: string | null;
  riskLevel?: 'danger' | 'warning' | 'info' | 'ok';
  risks?: Array<{ level: string; msg: string }>;
  /** Databricks: usuário derivado da atividade (sem cadastro, e-mail ou validade). */
  activityOnly?: boolean;
  registros?: number | null;
  ultimaAtividade?: string | null;
  /** Databricks: equipes em que a pessoa registrou (o nome não identifica homônimos). */
  equipes?: string[];
}

export interface KartadoReporting {
  origin?: string | null;
  id?: string;
  number?: string | number | null;
  roadName?: string | null;
  km?: string | number | null;
  status?: string | null;
  occurrenceType?: string | null;
  foundAt?: string | null;
  createdAt?: string | null;
  prazo?: string | null;
}

export interface KartadoAlert {
  id: string;
  severity: 'danger' | 'warning' | 'info' | string;
  title: string;
  desc?: string;
  action?: string;
  count?: number;
  details?: Record<string, unknown> | null;
}

export interface KartadoConcessionDashboard {
  databricks?: boolean;
  pagedReportings?: boolean;
  company: KartadoCompany;
  alerts?: KartadoAlert[];
  summary: Record<string, number | string | null>;
  users: { users: KartadoUser[]; counts: Record<string, number>; alertas?: KartadoAlert[] };
  reportings: {
    items: KartadoReporting[];
    recent?: KartadoReporting[];
    alerts?: KartadoAlert[];
    counts: Record<string, number>;
    byStatus?: Array<{ name: string; count: number }>;
    byType?: Array<{ name: string; count: number }>;
    byRoad?: Array<{ name: string; count: number }>;
    byOrigin?: Array<{ name: string; count: number }>;
  };
  photos15d?: {
    reportingUuids?: string[];
    totalPhotos?: number | null;
    totalFetched?: number;
    error?: string | null;
  } | null;
}

export interface KartadoDashboard {
  concessoes: KartadoConcessionDashboard[];
  totals: { usuariosAtivos: number; apontamentos: number; alertas: number; criticos: number };
  generatedAt: string;
  source: string;
}

export async function loadKartadoCompanies(): Promise<KartadoCompany[]> {
  const result = await request<{ success: boolean; companies: KartadoCompany[]; error?: string }>('/companies');
  if (!result.success) throw new Error(result.error || 'Concessões Kartado indisponíveis.');
  return result.companies || [];
}

export async function loadKartadoConcession(
  company: KartadoCompany,
  options: { summaryOnly?: boolean; overviewOnly?: boolean; force?: boolean } = {},
): Promise<KartadoConcessionDashboard> {
  const result = await request<{
    success: boolean;
    dashboard: KartadoConcessionDashboard;
    error?: string;
  }>('/dashboard', {
    companyUuid: company.uuid || company.id,
    companyName: company.name,
    summaryOnly: options.summaryOnly || false,
    cardsOnly: options.summaryOnly === true,
    overviewOnly: options.overviewOnly === true,
    force: options.force || false,
  });
  if (!result.success || !result.dashboard) {
    throw new Error(result.error || `Dados de ${company.name} indisponíveis.`);
  }
  return result.dashboard;
}

export async function loadKartadoHealth(
  company: KartadoCompany,
  options: { force?: boolean } = {},
): Promise<KartadoConcessionDashboard> {
  const result = await request<{
    success: boolean;
    dashboard: KartadoConcessionDashboard;
    error?: string;
  }>('/health', {
    compact: true,
    companyUuid: company.uuid || company.id,
    companyName: company.name,
    force: options.force || false,
  });
  if (!result.success || !result.dashboard) {
    throw new Error(result.error || `Saúde de ${company.name} indisponível.`);
  }
  return result.dashboard;
}

export function loadKartadoTrends(companyUuid: string, force: boolean) {
  return request<{ items: import('@/utils/kartadoTrends').TrendRow[]; total: number }>('/trends', {
    companyUuid,
    force,
  });
}

async function request<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 90_000);
  let response: Response;
  try {
    response = await fetch(`/api/v1/kartado${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('A consulta ao Kartado excedeu 90 segundos. Tente novamente.');
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
  const payload = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !payload) {
    throw new Error(payload?.error || `Falha ao consultar o Kartado (${response.status}).`);
  }
  return payload;
}

export async function loadKartadoDashboard(): Promise<KartadoDashboard> {
  const result = await request<{ success: boolean; dashboard: KartadoDashboard; error?: string }>('/multi');
  if (!result.success || !result.dashboard) throw new Error(result.error || 'Dashboard Kartado indisponível.');
  return result.dashboard;
}

export async function searchKartadoUsers(companyUuid: string, query: string): Promise<KartadoUser[]> {
  const result = await request<{ success: boolean; users: KartadoUser[]; error?: string }>('/search', {
    companyUuid,
    query,
  });
  if (!result.success) throw new Error(result.error || 'Busca Kartado indisponível.');
  return result.users || [];
}

export async function loadKartadoReportings(
  companyUuid: string,
  options: { foundAtAfter?: string; foundAtBefore?: string; origin?: string } = {},
): Promise<KartadoConcessionDashboard['reportings']> {
  const result = await request<{
    success: boolean;
    metrics?: KartadoConcessionDashboard['reportings'];
    error?: string;
  }>('/reportings', {
    companyUuid,
    foundAtAfter: options.foundAtAfter || '',
    foundAtBefore: options.foundAtBefore || '',
    origin: options.origin || '',
    pageSize: 100,
    maxPages: 2,
  });
  if (!result.success || !result.metrics) {
    throw new Error(result.error || 'Apontamentos Kartado indisponíveis.');
  }
  return result.metrics;
}

// ── RDO e Contratos (somente Databricks) ─────────────────────────────────────
type Count = { name: string; count: number };
export interface KartadoRdoData {
  mes: string;
  meses: Array<{ mes: string; total: number }>;
  resumo: {
    rdos: number;
    dias: number;
    diasSemTrabalho: number;
    trabalhadores: number;
    veiculos: number;
    equipamentos: number;
    ocorrencias: number;
    apontamentos: number;
  };
  porAprovacao: Count[];
  porEquipe: Count[];
  maoDeObra: Count[];
  ocorrencias: Array<{
    rdo: string | null;
    data: string | null;
    origem: string | null;
    descricao: string | null;
    detalhe: string | null;
    inicio: string | null;
    fim: string | null;
    duracao: string | null;
  }>;
  rdos: Array<{
    uuid: string;
    numero: string | null;
    link: string | null;
    data: string | null;
    equipe: string | null;
    subempreiteira: string | null;
    responsavel: string | null;
    fiscal: string | null;
    aprovacao: string | null;
    semTrabalho: boolean;
    clima: string | null;
    condicoes: string | null;
    trabalhadores: number;
    veiculos: number;
    equipamentos: number;
    ocorrencias: number;
    apontamentos: number;
    imagens: number;
  }>;
}

export interface KartadoContractsData {
  contratos: Array<{
    uuid: string;
    link: string | null;
    nome: string | null;
    status: string | null;
    empresa: string | null;
    numeroObjeto: string | null;
    responsavel: string | null;
    inicio: string | null;
    fim: string | null;
    valorTotal: number | null;
    valorGasto: number | null;
    pctGasto: number | null;
    tipos: Array<{ tipo: string; secoes: number }>;
    itens: number;
  }>;
  itensSaldoBaixo: Array<{
    contrato: string | null;
    codigo: string | null;
    nome: string | null;
    unidade: string | null;
    tipo: string | null;
    quantidade: number | null;
    restante: number | null;
  }>;
  utilizacoes: Array<{ status: string; tipo: string | null; registros: number; valor: number }>;
  avaliacoes: Array<{
    contrato: string | null;
    nome: string | null;
    numero: string | null;
    data: string | null;
    status: string | null;
    nota: number | null;
    boletim: string | null;
  }>;
}

export async function loadKartadoRdo(companyUuid: string, month = ''): Promise<KartadoRdoData> {
  const result = await request<KartadoRdoData & { success: boolean; error?: string }>('/rdo', { companyUuid, month });
  if (!result.success) throw new Error(result.error || 'RDOs indisponíveis.');
  return result;
}

export async function loadKartadoContracts(companyUuid: string): Promise<KartadoContractsData> {
  const result = await request<KartadoContractsData & { success: boolean; error?: string }>('/contratos', {
    companyUuid,
  });
  if (!result.success) throw new Error(result.error || 'Contratos indisponíveis.');
  return result;
}
