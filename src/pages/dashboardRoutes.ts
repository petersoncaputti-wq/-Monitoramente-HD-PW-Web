import type { SystemKey } from '@/types/auth';

// Rotas do painel: fonte única para a moldura (DashboardPage) e para as áreas
// que navegam entre abas (ex.: ProjectWisePage).
export type DashboardTab =
  | 'storage'
  | 'projectWiseUsers'
  | 'tickets'
  | 'kartadoAudit'
  | 'kartadoHealth'
  | 'kartadoEco'
  | 'kartadoTickets'
  | 'mgi'
  | 'propeller'
  | 'settings';

export const DASHBOARD_ROUTES: Record<DashboardTab, string> = {
  mgi: '/mgi/chamados',
  propeller: '/propeller/levantamentos',
  storage: '/projectwise/armazenamento',
  projectWiseUsers: '/projectwise/usuarios-pw',
  tickets: '/projectwise/chamados',
  kartadoAudit: '/kartado/auditoria',
  kartadoHealth: '/kartado/saude',
  kartadoEco: '/kartado/acompanhamento-eco',
  kartadoTickets: '/kartado/chamados',
  settings: '/configuracoes',
};

export const DASHBOARD_TAB_LABELS: Record<DashboardTab, string> = {
  mgi: 'Chamados',
  propeller: 'Levantamentos',
  storage: 'Armazenamento',
  projectWiseUsers: 'Usuários PW',
  tickets: 'Chamados',
  kartadoAudit: 'Auditoria',
  kartadoHealth: 'Saúde',
  kartadoEco: 'Acompanhamento',
  kartadoTickets: 'Chamados',
  settings: 'Configurações',
};

// Sistema de cada aba (a de configurações não pertence a nenhum).
export const DASHBOARD_TAB_SYSTEM: Record<DashboardTab, SystemKey | null> = {
  mgi: 'mgi',
  propeller: 'propeller',
  storage: 'projectwise',
  projectWiseUsers: 'projectwise',
  tickets: 'projectwise',
  kartadoAudit: 'kartado',
  kartadoHealth: 'kartado',
  kartadoEco: 'kartado',
  kartadoTickets: 'kartado',
  settings: null,
};

export const LEGACY_DASHBOARD_ROUTES: Record<string, string> = {
  '/totvs': DASHBOARD_ROUTES.mgi,
  '/totvs/chamados': DASHBOARD_ROUTES.mgi,
  '/armazenamento': DASHBOARD_ROUTES.storage,
  '/usuarios-pw': DASHBOARD_ROUTES.projectWiseUsers,
  '/chamados': DASHBOARD_ROUTES.tickets,
  '/projectwise/configuracoes': DASHBOARD_ROUTES.settings,
};

export function getDashboardTab(pathname: string): DashboardTab | null {
  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  const matchedRoute = Object.entries(DASHBOARD_ROUTES).find(([, route]) => route === normalizedPath);
  return (matchedRoute?.[0] as DashboardTab | undefined) ?? null;
}

export type ProjectWiseTab = Extract<DashboardTab, 'storage' | 'projectWiseUsers' | 'tickets'>;

export function isProjectWiseTab(tab: DashboardTab | null): tab is ProjectWiseTab {
  return tab === 'storage' || tab === 'projectWiseUsers' || tab === 'tickets';
}
