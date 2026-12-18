import { KartadoTicketsPage } from '@/pages/KartadoTicketsPage';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { KartadoUnitReportings } from '@/components/KartadoUnitReportings';
import { KartadoReportingTrends } from '@/components/KartadoReportingTrends';
import { KartadoInventory } from '@/components/KartadoInventory';
import { KartadoUnitMap } from '@/components/KartadoUnitMap';
import { KartadoUnitContracts, KartadoUnitRdo } from '@/components/KartadoUnitOperations';
import { InventoryCache, prefetchUnitInventory } from '@/services/kartadoInventoryService';
import {
  loadKartadoCompanies,
  loadKartadoConcession,
  loadKartadoHealth,
  loadKartadoReportings,
  searchKartadoUsers,
  type KartadoConcessionDashboard,
  type KartadoCompany,
  type KartadoAlert,
  type KartadoReporting,
  type KartadoUser,
} from '@/services/kartadoService';

type KartadoTab = 'overview' | 'users' | 'reportings' | 'inventory' | 'assets' | 'alerts' | 'tickets';
type KartadoArea = 'audit' | 'health';

function UnitModal({
  title,
  onClose,
  header,
  children,
}: {
  title: string;
  onClose: () => void;
  header: ReactNode;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    dialog?.showModal();
    document.body.style.overflow = 'hidden';
    return () => {
      dialog?.close();
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-labelledby="kartado-unit-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto h-[100dvh] max-h-none w-full max-w-none overflow-hidden border-0 bg-white p-0 text-surface-900 shadow-2xl backdrop:bg-surface-900/60 sm:h-[92dvh] sm:max-h-[92dvh] sm:w-[94vw] sm:rounded-3xl"
    >
      <div className="flex h-full min-h-0 flex-col">
        <header className="shrink-0 border-b border-brand-100 bg-white p-4 sm:px-6">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-xs font-semibold uppercase tracking-wider text-brand-700">Detalhes da unidade</p>
              <h2 id="kartado-unit-title" className="mt-1 break-words text-lg font-semibold sm:text-2xl">
                {title}
              </h2>
            </div>
            <button
              autoFocus
              type="button"
              onClick={onClose}
              aria-label="Fechar detalhes da unidade"
              className="shrink-0 rounded-xl border border-brand-100 px-4 py-2 text-sm font-semibold text-brand-700 hover:bg-brand-50"
            >
              Fechar <span aria-hidden="true">×</span>
            </button>
          </div>
          {header}
        </header>
        <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-4 sm:p-6">{children}</div>
      </div>
    </dialog>,
    document.body,
  );
}

const tabs: Array<{ id: KartadoTab; label: string }> = [
  { id: 'overview', label: 'Visão geral' },
  { id: 'users', label: 'Usuários' },
  { id: 'reportings', label: 'Apontamentos' },
  { id: 'inventory', label: 'Inventário' },
  { id: 'assets', label: 'Ativos' },
  { id: 'alerts', label: 'Alertas' },
  { id: 'tickets', label: 'Chamados' },
];

const numberFormatter = new Intl.NumberFormat('pt-BR');
const PAGE_SIZE_OPTIONS = [20, 40, 80, 160, 200] as const;
const INACTIVE_UNITS = ['Sisobras Ecovias Noroeste Paulista', 'Sisobras Ecovias Raposo Castello'] as const;

function formatNumber(value: number) {
  return numberFormatter.format(Number.isFinite(value) ? value : 0);
}

// "Dados até": a Kartado carrega o Databricks a cada 3 h (6h às 20h30).
function formatDataAte(value: string) {
  return new Date(value).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
  });
}

// "Dados até": a carga mais recente entre as unidades. Sem aviso de unidade parada:
// unidades com pouco movimento (ex.: Faixa de Domínio) geravam dúvida (pedido 2026-12-10).
function DataFreshness({ units }: { units: Array<{ name: string; dadosAte: string }> }) {
  if (!units.length) return null;
  const dates = units.map((unit) => unit.dadosAte).sort();
  const latest = dates[dates.length - 1];
  return (
    <div className="rounded-2xl border border-brand-100 bg-brand-50 px-4 py-3 text-sm text-surface-700">
      <p>
        Dados até <strong>{formatDataAte(latest)}</strong>. A Kartado atualiza a base a cada 3 horas, das 6h às 20h30.
      </p>
    </div>
  );
}

function MetricCard({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-[22px] border border-brand-100 bg-white p-5 shadow-soft">
      <p className="text-xs font-semibold uppercase tracking-[0.15em] text-brand-700">{label}</p>
      <p className="mt-3 text-3xl font-semibold text-surface-900">
        {typeof value === 'number' ? formatNumber(value) : value}
      </p>
    </div>
  );
}

interface ChartDatum {
  label: string;
  value: number;
}

function BarChart({ data, emptyMessage = 'Sem dados disponíveis.' }: { data: ChartDatum[]; emptyMessage?: string }) {
  const visible = data.filter((item) => item.value >= 0).slice(0, 12);
  const maximum = Math.max(...visible.map((item) => item.value), 1);

  if (!visible.length) {
    return <p className="py-8 text-center text-sm text-surface-600">{emptyMessage}</p>;
  }

  return (
    <div className="space-y-3">
      {visible.map((item) => (
        <div key={item.label} title={`${item.label}: ${formatNumber(item.value)}`}>
          <div className="mb-1 flex items-center justify-between gap-3 text-xs">
            <span className="truncate font-medium text-surface-700">{item.label}</span>
            <span className="shrink-0 font-semibold tabular-nums text-surface-900">{formatNumber(item.value)}</span>
          </div>
          <div className="h-3 overflow-hidden rounded-full bg-brand-50">
            <div
              className="h-full min-w-1 rounded-full bg-brand-700 transition-all duration-500"
              style={{ width: item.value === 0 ? '0%' : `${Math.max(2, (item.value / maximum) * 100)}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

function ChartCard({ title, description, data }: { title: string; description: string; data: ChartDatum[] }) {
  return (
    <article className="rounded-[24px] border border-brand-100 bg-white p-5 shadow-soft">
      <h3 className="text-base font-semibold text-surface-900">{title}</h3>
      <p className="mt-1 text-xs leading-5 text-surface-600">{description}</p>
      <div className="mt-5">
        <BarChart data={data} />
      </div>
    </article>
  );
}

function Pagination({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const first = total ? (safePage - 1) * pageSize + 1 : 0;
  const last = Math.min(safePage * pageSize, total);

  return (
    <div className="flex flex-col gap-3 border-t border-brand-100 pt-4 text-sm text-surface-700 sm:flex-row sm:items-center sm:justify-between">
      <span>
        Exibindo {formatNumber(first)}–{formatNumber(last)} de {formatNumber(total)}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2">
          <span className="text-xs">Por página</span>
          <select
            value={pageSize}
            onChange={(event) => onPageSizeChange(Number(event.target.value))}
            className="rounded-xl border border-brand-100 bg-white px-3 py-2 text-sm"
          >
            {PAGE_SIZE_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={safePage <= 1}
          onClick={() => onPageChange(safePage - 1)}
          className="rounded-xl border border-brand-100 px-3 py-2 font-semibold text-brand-700 disabled:opacity-40"
        >
          Anterior
        </button>
        <span className="min-w-20 text-center text-xs">
          {safePage} de {totalPages}
        </span>
        <button
          type="button"
          disabled={safePage >= totalPages}
          onClick={() => onPageChange(safePage + 1)}
          className="rounded-xl border border-brand-100 px-3 py-2 font-semibold text-brand-700 disabled:opacity-40"
        >
          Próxima
        </button>
      </div>
    </div>
  );
}

function AlertDetails({
  alert,
  users,
  reportings,
}: {
  alert: KartadoAlert;
  users: KartadoUser[];
  reportings: KartadoReporting[];
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const today = new Date().toISOString().slice(0, 10);
  const in30 = new Date();
  in30.setDate(in30.getDate() + 30);
  const in30Date = in30.toISOString().slice(0, 10);
  const affectedUsers = useMemo(() => {
    if (alert.id === 'users-expired') {
      return users.filter((user) => user.expirationDate && user.expirationDate < today);
    }
    if (alert.id === 'users-without-email') {
      return users.filter((user) => !user.email);
    }
    if (alert.id === 'users-expiring') {
      return users.filter(
        (user) => user.expirationDate && user.expirationDate >= today && user.expirationDate <= in30Date,
      );
    }
    return [];
  }, [alert.id, in30Date, today, users]);

  const affectedReportings = useMemo(() => {
    if (alert.id !== 'open') return [];
    const openStatuses = [
      'aberto',
      'open',
      'pendente',
      'pending',
      'em andamento',
      'in progress',
      'novo',
      'new',
      'aguardando',
      'identificado',
      'programado',
      'em execução',
      'em análise',
      'execução provisória',
    ];
    return reportings.filter((item) =>
      openStatuses.some((status) =>
        String(item.status || '')
          .toLocaleLowerCase('pt-BR')
          .includes(status),
      ),
    );
  }, [alert.id, reportings]);

  const isUserAlert = alert.id.startsWith('users-');
  const hasDetails = isUserAlert ? affectedUsers.length > 0 : affectedReportings.length > 0;
  const term = search.trim().toLocaleLowerCase('pt-BR');
  const filteredUsers = affectedUsers.filter(
    (user) =>
      !term ||
      [user.fullName, user.username, user.email, user.expirationDate].some((value) =>
        String(value || '')
          .toLocaleLowerCase('pt-BR')
          .includes(term),
      ),
  );
  const filteredReportings = affectedReportings.filter(
    (item) =>
      !term ||
      [item.number, item.roadName, item.km, item.occurrenceType, item.status, item.foundAt].some((value) =>
        String(value || '')
          .toLocaleLowerCase('pt-BR')
          .includes(term),
      ),
  );
  const records = isUserAlert ? filteredUsers : filteredReportings;
  const visible = records.slice((page - 1) * pageSize, page * pageSize);

  useEffect(() => setPage(1), [search, pageSize]);

  if (!hasDetails) return null;

  return (
    <div className="mt-4 border-t border-brand-100 pt-4">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="rounded-xl border border-brand-200 bg-white px-4 py-2 text-xs font-semibold text-brand-700 hover:bg-brand-50"
        aria-expanded={open}
      >
        {open
          ? 'Recolher detalhes'
          : `Ver ${formatNumber(records.length)} ${isUserAlert ? 'usuário(s)' : 'apontamento(s)'}`}
      </button>
      {open ? (
        <div className="mt-4 rounded-2xl border border-brand-100 bg-white p-4">
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={
              isUserAlert ? 'Buscar por nome, usuário ou e-mail' : 'Buscar por número, rodovia, km, tipo ou status'
            }
            className="w-full rounded-xl border border-brand-100 px-4 py-3 text-sm"
          />
          <div className="mt-3 overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead className="border-b border-brand-100 text-xs uppercase tracking-wide text-surface-600">
                {isUserAlert ? (
                  <tr>
                    <th className="p-3">Nome</th>
                    <th className="p-3">Usuário</th>
                    <th className="p-3">E-mail</th>
                    <th className="p-3">Expiração</th>
                  </tr>
                ) : (
                  <tr>
                    <th className="p-3">Número</th>
                    <th className="p-3">Rodovia</th>
                    <th className="p-3">Km</th>
                    <th className="p-3">Tipo</th>
                    <th className="p-3">Status</th>
                    <th className="p-3">Data</th>
                  </tr>
                )}
              </thead>
              <tbody>
                {isUserAlert
                  ? (visible as KartadoUser[]).map((user, index) => (
                      <tr key={user.id || `${user.username}-${index}`} className="border-b border-brand-50">
                        <td className="p-3 font-medium text-surface-900">{user.fullName || '—'}</td>
                        <td className="p-3">{user.username || '—'}</td>
                        <td className="p-3">{user.email || '—'}</td>
                        <td className="p-3">{user.expirationDate || '—'}</td>
                      </tr>
                    ))
                  : (visible as KartadoReporting[]).map((item, index) => (
                      <tr key={item.id || `${item.number}-${index}`} className="border-b border-brand-50">
                        <td className="p-3">{item.number || '—'}</td>
                        <td className="p-3">{item.roadName || '—'}</td>
                        <td className="p-3">{item.km ?? '—'}</td>
                        <td className="p-3">{item.occurrenceType || '—'}</td>
                        <td className="p-3">{item.status || '—'}</td>
                        <td className="p-3">{item.foundAt || item.createdAt || '—'}</td>
                      </tr>
                    ))}
              </tbody>
            </table>
          </div>
          {!records.length ? (
            <p className="py-5 text-center text-sm text-surface-600">Nenhum registro corresponde à busca.</p>
          ) : null}
          <Pagination
            page={page}
            pageSize={pageSize}
            total={records.length}
            onPageChange={setPage}
            onPageSizeChange={setPageSize}
          />
          {!isUserAlert && Number(alert.count || 0) > affectedReportings.length ? (
            <p className="mt-3 text-xs text-amber-700">
              A lista apresenta os registros carregados na amostra atual; o total informado pela API é{' '}
              {formatNumber(Number(alert.count || 0))}.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function healthStatus(score: number) {
  return score >= 75
    ? { label: 'Saudável', color: 'text-emerald-700', background: 'bg-emerald-50', bar: 'bg-emerald-500' }
    : score >= 45
      ? { label: 'Atenção', color: 'text-amber-700', background: 'bg-amber-50', bar: 'bg-amber-500' }
      : { label: 'Crítico', color: 'text-red-700', background: 'bg-red-50', bar: 'bg-red-500' };
}

function HealthGauge({ score }: { score: number }) {
  const status = healthStatus(score);
  const radius = 34;
  const circumference = 2 * Math.PI * radius;
  const dash = (Math.min(100, Math.max(0, score)) / 100) * circumference;
  return (
    <svg width="84" height="84" viewBox="0 0 84 84" aria-label={`Score ${score} de 100`}>
      <circle cx="42" cy="42" r={radius} fill="none" stroke="#e5efe9" strokeWidth="8" />
      <circle
        cx="42"
        cy="42"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="8"
        strokeDasharray={`${dash} ${circumference - dash}`}
        strokeLinecap="round"
        transform="rotate(-90 42 42)"
        className={status.color}
      />
      <text x="42" y="47" textAnchor="middle" className="fill-current text-base font-bold">
        {score}
      </text>
    </svg>
  );
}

function HealthPillar({
  label,
  score,
  detail,
  available = true,
}: {
  label: string;
  score: number;
  detail: string;
  available?: boolean;
}) {
  const status = healthStatus(score);
  return (
    <div className={`rounded-2xl border border-brand-100 p-4 ${available ? 'bg-white' : 'bg-surface-50 opacity-70'}`}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-semibold text-surface-900">{label}</span>
        <span className={`font-semibold tabular-nums ${available ? status.color : 'text-surface-500'}`}>
          {available ? `${score}/100` : '—'}
        </span>
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-brand-50">
        <div
          className={`h-full rounded-full ${available ? status.bar : 'bg-surface-300'}`}
          style={{ width: available ? `${score}%` : '0%' }}
        />
      </div>
      <p className="mt-2 text-xs leading-5 text-surface-600">{detail}</p>
    </div>
  );
}

function HealthUnitDetails({ unit }: { unit: KartadoConcessionDashboard }) {
  const summary = unit.summary;
  const score = Number(summary.saudeScore || 0);
  const status = healthStatus(score);
  const daysScore = Number(summary.diasUsoScore || 0);
  const days15Score = Number(summary.dias15Score || 0);
  const photosScore = Number(summary.pctFotosHistorico ?? summary.pctFotosNaAmostra ?? 0);
  const programmingScore = Number(summary.programacaoDimScore || 0);
  const programmingAvailable = summary.programacaoDimScore !== null && summary.programacaoDimScore !== undefined;
  return (
    <div className="rounded-b-2xl border border-t-0 border-brand-700 bg-brand-50/40 p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <HealthGauge score={score} />
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-brand-700">Detalhamento da unidade</p>
          <h4 className="mt-1 text-xl font-semibold text-surface-900">{unit.company.name}</h4>
          <span
            className={`mt-2 inline-block rounded-full px-3 py-1 text-xs font-semibold ${status.background} ${status.color}`}
          >
            {status.label}
          </span>
        </div>
      </div>
      <div className="mt-6 grid gap-4 md:grid-cols-2">
        <HealthPillar
          label="Dias de uso no mês"
          score={daysScore}
          detail={`${formatNumber(Number(summary.diasUsados || 0))} de ${formatNumber(Number(summary.diasUteisDecorridos || 0))} dias úteis com atividade.`}
        />
        <HealthPillar
          label="Atividade nos últimos 15 dias"
          score={days15Score}
          detail={`${formatNumber(Number(summary.dias15Usados || 0))} de ${formatNumber(Number(summary.diasUteisJanela || 0))} dias úteis com atividade.`}
        />
        <HealthPillar
          label="Apontamentos com foto"
          score={photosScore}
          detail={`${formatNumber(Number(summary.apontamentosFotoComFoto || 0))} apontamentos com foto; ${formatNumber(Number(unit.photos15d?.totalPhotos || 0))} fotos encontradas.`}
          available={summary.pctFotosHistorico !== null || summary.pctFotosNaAmostra !== null}
        />
        <HealthPillar
          label="Programações"
          score={programmingScore}
          detail={
            programmingAvailable
              ? `${formatNumber(Number(summary.programacaoConcluidas || 0))} concluídas, ${formatNumber(Number(summary.programacaoEmAndamento || 0))} em andamento e ${formatNumber(Number(summary.programacaoAtrasadas || 0))} atrasadas.`
              : 'Sem programações disponíveis para o período.'
          }
          available={programmingAvailable}
        />
      </div>
    </div>
  );
}

function KartadoHealthPanel({
  units,
  loading,
  completed,
  total,
}: {
  units: KartadoConcessionDashboard[];
  loading: boolean;
  completed: number;
  total: number;
}) {
  const [selectedUuid, setSelectedUuid] = useState('');
  const [explanationOpen, setExplanationOpen] = useState(false);
  const [filter, setFilter] = useState<'all' | 'healthy' | 'attention' | 'critical'>('all');
  const [order, setOrder] = useState<'score' | 'volume' | 'name'>('score');
  const globalRanking = [...units].sort(
    (a, b) => Number(b.summary.saudeScore || 0) - Number(a.summary.saudeScore || 0),
  );
  const ranked = units
    .filter((unit) => {
      const score = Number(unit.summary.saudeScore || 0);
      return (
        filter === 'all' ||
        (filter === 'healthy' && score >= 75) ||
        (filter === 'attention' && score >= 45 && score < 75) ||
        (filter === 'critical' && score < 45)
      );
    })
    .sort((a, b) =>
      order === 'name'
        ? a.company.name.localeCompare(b.company.name, 'pt-BR')
        : order === 'volume'
          ? Number(b.summary.apontamentosTotal || 0) - Number(a.summary.apontamentosTotal || 0)
          : Number(b.summary.saudeScore || 0) - Number(a.summary.saudeScore || 0),
    );
  const average = units.length
    ? Math.round(units.reduce((sum, unit) => sum + Number(unit.summary.saudeScore || 0), 0) / units.length)
    : 0;
  const healthy = units.filter((unit) => Number(unit.summary.saudeScore || 0) >= 75).length;
  const attention = units.filter(
    (unit) => Number(unit.summary.saudeScore || 0) >= 45 && Number(unit.summary.saudeScore || 0) < 75,
  ).length;
  const critical = units.filter((unit) => Number(unit.summary.saudeScore || 0) < 45).length;

  return (
    <div className="space-y-5">
      <div className="rounded-[24px] border border-brand-100 bg-white shadow-soft">
        <button
          type="button"
          onClick={() => setExplanationOpen((current) => !current)}
          aria-expanded={explanationOpen}
          className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left"
        >
          <div>
            <h3 className="font-semibold text-surface-900">Entenda o Score de Saúde</h3>
            <p className="mt-1 text-sm text-surface-600">
              Veja como o indicador representa o uso operacional do Kartado.
            </p>
          </div>
          <span className="shrink-0 text-sm font-semibold text-brand-700">
            {explanationOpen ? 'Recolher' : 'Ver explicação'}
          </span>
        </button>
        {explanationOpen ? (
          <div className="border-t border-brand-100 px-5 py-5">
            <p className="max-w-4xl text-sm leading-6 text-surface-700">
              O Score de Saúde indica como cada unidade utiliza o Kartado no dia a dia. A nota considera frequência de
              registros, atividade recente, evidências fotográficas e execução das programações. Quanto mais próxima de
              100, mais contínuo e completo é o uso da plataforma.
            </p>
            <div className="mt-5 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
              {[
                ['Dias de uso', 'Frequência de registros nos dias úteis do mês.'],
                ['Últimos 15 dias', 'Continuidade da atividade nos dias úteis mais recentes.'],
                ['Com foto', 'Presença de evidências fotográficas nos apontamentos.'],
                ['Programações', 'Execução das atividades planejadas, com impacto dos atrasos.'],
              ].map(([title, description]) => (
                <div key={title} className="rounded-2xl border border-brand-100 bg-brand-50/50 p-4">
                  <p className="text-sm font-semibold text-surface-900">{title}</p>
                  <p className="mt-2 text-xs leading-5 text-surface-600">{description}</p>
                </div>
              ))}
            </div>
            <div className="mt-5 flex flex-wrap gap-2 text-xs font-semibold">
              <span className="rounded-full bg-emerald-50 px-3 py-2 text-emerald-700">75–100 · Saudável</span>
              <span className="rounded-full bg-amber-50 px-3 py-2 text-amber-700">45–74 · Atenção</span>
              <span className="rounded-full bg-red-50 px-3 py-2 text-red-700">0–44 · Crítico</span>
            </div>
            <p className="mt-4 text-xs leading-5 text-surface-600">
              Pilares sem dados disponíveis são desconsiderados da média, em vez de receber nota zero. Quando a unidade
              não possui apontamentos, o score final é zero. O indicador avalia o uso operacional da plataforma; não
              representa disponibilidade técnica, desempenho contratual ou avaliação individual de pessoas.
            </p>
          </div>
        ) : null}
      </div>
      {loading ? (
        <div className="rounded-2xl border border-brand-100 bg-brand-50 p-4 text-sm text-brand-700">
          Calculando saúde das unidades: {completed} de {total} concluídas.
        </div>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard label="Score médio" value={`${average}/100`} />
        <MetricCard label="Saudáveis" value={healthy} />
        <MetricCard label="Atenção" value={attention} />
        <MetricCard label="Críticas" value={critical} />
      </div>
      <div className="grid gap-5 xl:grid-cols-2">
        <ChartCard
          title="Score por unidade"
          description="Visão gerencial comparativa da saúde operacional."
          data={globalRanking.map((unit) => ({
            label: unit.company.name,
            value: Number(unit.summary.saudeScore || 0),
          }))}
        />
        <ChartCard
          title="Volume por unidade"
          description="Quantidade de apontamentos para comparação com o score."
          data={[...units]
            .sort((a, b) => Number(b.summary.apontamentosTotal || 0) - Number(a.summary.apontamentosTotal || 0))
            .map((unit) => ({ label: unit.company.name, value: Number(unit.summary.apontamentosTotal || 0) }))}
        />
      </div>
      <div className="rounded-[28px] border border-brand-100 bg-white p-5 shadow-soft">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h3 className="text-lg font-semibold text-surface-900">Ranking e diagnóstico</h3>
            <p className="mt-1 text-sm text-surface-700">
              Compare as unidades e selecione uma para analisar os quatro pilares.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <select
              value={filter}
              onChange={(event) => setFilter(event.target.value as typeof filter)}
              className="rounded-xl border border-brand-100 bg-white px-3 py-2 text-sm"
            >
              <option value="all">Todas as situações</option>
              <option value="healthy">Saudáveis</option>
              <option value="attention">Atenção</option>
              <option value="critical">Críticas</option>
            </select>
            <select
              value={order}
              onChange={(event) => setOrder(event.target.value as typeof order)}
              className="rounded-xl border border-brand-100 bg-white px-3 py-2 text-sm"
            >
              <option value="score">Ordenar por score</option>
              <option value="volume">Ordenar por volume</option>
              <option value="name">Ordenar por nome</option>
            </select>
          </div>
        </div>
        <div className="mt-5 space-y-3">
          {ranked.map((unit) => {
            const score = Number(unit.summary.saudeScore || 0);
            const status = healthStatus(score);
            const expanded = selectedUuid === unit.company.uuid;
            const globalRank = globalRanking.findIndex((item) => item.company.uuid === unit.company.uuid) + 1;
            return (
              <div key={unit.company.uuid}>
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setSelectedUuid((current) => (current === unit.company.uuid ? '' : unit.company.uuid))}
                  className={`grid w-full gap-3 border p-4 text-left transition sm:grid-cols-[44px_1fr_100px] sm:items-center ${expanded ? 'rounded-t-2xl border-brand-700 bg-brand-50' : 'rounded-2xl border-brand-100 hover:bg-brand-50/50'}`}
                >
                  <span className="text-center text-lg font-semibold text-surface-500">#{globalRank}</span>
                  <div>
                    <span className="font-semibold text-surface-900">{unit.company.name}</span>
                    <p className="mt-1 text-xs text-surface-600">
                      {formatNumber(Number(unit.summary.apontamentosTotal || 0))} apontamentos
                    </p>
                    <div className="mt-2 h-2 overflow-hidden rounded-full bg-brand-50">
                      <div className={`h-full rounded-full ${status.bar}`} style={{ width: `${score}%` }} />
                    </div>
                  </div>
                  <div className="text-right">
                    <span className={`text-xl font-bold ${status.color}`}>{score}</span>
                    <span className={`block text-xs ${status.color}`}>
                      {expanded ? 'Recolher detalhes' : status.label}
                    </span>
                  </div>
                </button>
                {expanded ? <HealthUnitDetails unit={unit} /> : null}
              </div>
            );
          })}
          {!ranked.length ? (
            <p className="py-8 text-center text-sm text-surface-600">
              Nenhuma unidade corresponde ao filtro selecionado.
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function riskLabel(user: KartadoUser) {
  return user.riskLevel === 'danger'
    ? 'Crítico'
    : user.riskLevel === 'warning'
      ? 'Atenção'
      : user.riskLevel === 'info'
        ? 'Informativo'
        : 'Regular';
}

export function KartadoPage({ area }: { area: KartadoArea }) {
  const inventoryCache = useMemo(() => new InventoryCache(), []);
  const [unitModalOpen, setUnitModalOpen] = useState(false);
  const [companies, setCompanies] = useState<KartadoCompany[]>([]);
  const [concessions, setConcessions] = useState<Record<string, KartadoConcessionDashboard>>({});
  const [failedCompanies, setFailedCompanies] = useState<Record<string, string>>({});
  const [detailedCompanies, setDetailedCompanies] = useState<Set<string>>(() => new Set());
  const [completedCount, setCompletedCount] = useState(0);
  const [selectedUuid, setSelectedUuid] = useState('');
  const [filteredConcession, setFilteredConcession] = useState<KartadoConcessionDashboard | null>(null);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [origin, setOrigin] = useState('');
  const [appliedFilters, setAppliedFilters] = useState<{ from: string; to: string; origin: string } | null>(null);
  const [tab, setTab] = useState<KartadoTab>('overview');
  const [search, setSearch] = useState('');
  const [remoteUsers, setRemoteUsers] = useState<KartadoUser[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [searching, setSearching] = useState(false);
  const [reportingsLoading, setReportingsLoading] = useState(false);
  const [reportingsError, setReportingsError] = useState('');
  const [usersPage, setUsersPage] = useState(1);
  const [usersPageSize, setUsersPageSize] = useState(20);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthCompleted, setHealthCompleted] = useState(0);
  const [healthConcessions, setHealthConcessions] = useState<Record<string, KartadoConcessionDashboard>>({});
  const [error, setError] = useState('');

  // Só a carga mais recente atualiza a tela: o StrictMode (dev) e um "Atualizar" no meio
  // de outra carga disparam duas, e a antiga somaria no contador ("12 de 6").
  const refreshRun = useRef(0);

  async function refresh(force = false) {
    const run = ++refreshRun.current;
    const current = () => run === refreshRun.current;
    setLoading(true);
    setError('');
    setSelectedUuid('');
    setFilteredConcession(null);
    setDateFrom('');
    setDateTo('');
    setOrigin('');
    setAppliedFilters(null);
    setConcessions({});
    setFailedCompanies({});
    setDetailedCompanies(new Set());
    setHealthConcessions({});
    setCompletedCount(0);
    try {
      const nextCompanies = await loadKartadoCompanies();
      if (!current()) return;
      setCompanies(nextCompanies);
      if (!nextCompanies.length) throw new Error('A conta Kartado não possui concessões ativas disponíveis.');

      await Promise.allSettled(
        nextCompanies.map(async (company) => {
          const uuid = company.uuid || company.id || '';
          try {
            const concession = await loadKartadoConcession(company, { summaryOnly: true, force });
            if (current()) setConcessions((previous) => ({ ...previous, [uuid]: concession }));
          } catch (reason) {
            const message = reason instanceof Error ? reason.message : 'Unidade indisponível.';
            if (current()) setFailedCompanies((previous) => ({ ...previous, [uuid]: message }));
          } finally {
            if (current()) setCompletedCount((previous) => previous + 1);
          }
        }),
      );
    } catch (reason) {
      if (current()) setError(reason instanceof Error ? reason.message : 'Não foi possível carregar o Kartado.');
    } finally {
      if (current()) setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  const selected = useMemo<KartadoConcessionDashboard | null>(
    () => (filteredConcession?.company.uuid === selectedUuid ? filteredConcession : concessions[selectedUuid] || null),
    [concessions, filteredConcession, selectedUuid],
  );

  useEffect(() => {
    if (area !== 'audit' || !unitModalOpen || !selectedUuid) return;
    const controller = new AbortController();
    // Apenas a unidade aberta; a aba compartilha esta coleta se for acessada.
    void prefetchUnitInventory(inventoryCache, selectedUuid, controller.signal).catch(() => {
      // A antecipação é opcional; falhas serão apresentadas na consulta da aba.
    });
    return () => controller.abort();
  }, [area, unitModalOpen, selectedUuid, inventoryCache]);

  const totals = useMemo(
    () =>
      Object.values(concessions).reduce(
        (result, concession) => ({
          users: result.users + Number(concession.summary.usuariosAtivos || 0),
          reportings: result.reportings + Number(concession.summary.apontamentosTotal || 0),
          alerts: result.alerts + Number(concession.summary.alertasTotal || 0),
          critical: result.critical + Number(concession.summary.alertasCriticos || 0),
        }),
        { users: 0, reportings: 0, alerts: 0, critical: 0 },
      ),
    [concessions],
  );

  const loadedConcessions = useMemo(
    () =>
      companies
        .map((company) => concessions[company.uuid || company.id || ''])
        .filter((item): item is KartadoConcessionDashboard => Boolean(item)),
    [companies, concessions],
  );

  // Databricks: usuários e equipes vêm da atividade (sem cadastro), e há "dados até".
  const fromDatabricks = loadedConcessions.some((item) => item.databricks || Boolean(item.summary.dadosAte));
  const usersLabel = fromDatabricks ? 'Usuários com atividade (30 dias)' : 'Usuários ativos';
  // "Dados até" por unidade (última alteração registrada na base de cada uma).
  const freshness = loadedConcessions.flatMap((item) =>
    typeof item.summary.dadosAte === 'string' && item.summary.dadosAte
      ? [{ name: item.company.name, dadosAte: item.summary.dadosAte }]
      : [],
  );

  const usersByCompany = loadedConcessions.map((item) => ({
    label: item.company.name,
    value: Number(item.summary.usuariosAtivos || 0),
  }));
  const reportingsByCompany = loadedConcessions.map((item) => ({
    label: item.company.name,
    value: Number(item.summary.apontamentosTotal || 0),
  }));

  async function selectCompany(company: KartadoCompany) {
    setUnitModalOpen(true);
    const uuid = company.uuid || company.id || '';
    setSelectedUuid(uuid);
    setFilteredConcession(null);
    setDateFrom('');
    setDateTo('');
    setOrigin('');
    setAppliedFilters(null);
    setReportingsError('');
    setRemoteUsers(null);
    if (detailedCompanies.has(uuid)) return;
    setLoading(true);
    setError('');
    try {
      const concession = await loadKartadoConcession(company);
      setConcessions((current) => ({ ...current, [uuid]: concession }));
      setDetailedCompanies((current) => new Set(current).add(uuid));
      setFailedCompanies((current) => {
        const next = { ...current };
        delete next[uuid];
        return next;
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível carregar a concessão.');
    } finally {
      setLoading(false);
    }
  }

  // Trava síncrona: o estado healthLoading só muda no próximo render, e o StrictMode
  // chamaria duas vezes (contador "12 de 6").
  const healthInFlight = useRef(false);

  async function openHealthArea() {
    if (healthLoading || healthInFlight.current || !companies.length) return;
    const pending = companies.filter((company) => !healthConcessions[company.uuid || company.id || '']);
    setHealthCompleted(companies.length - pending.length);
    if (!pending.length) return;

    healthInFlight.current = true;
    setHealthLoading(true);
    await Promise.allSettled(
      pending.map(async (company) => {
        const uuid = company.uuid || company.id || '';
        try {
          const concession = await loadKartadoHealth(company);
          setHealthConcessions((current) => ({ ...current, [uuid]: concession }));
          setFailedCompanies((current) => {
            const next = { ...current };
            delete next[uuid];
            return next;
          });
        } catch (reason) {
          const message = reason instanceof Error ? reason.message : 'Dados de saúde indisponíveis.';
          setFailedCompanies((current) => ({ ...current, [uuid]: message }));
        } finally {
          setHealthCompleted((current) => current + 1);
        }
      }),
    );
    healthInFlight.current = false;
    setHealthLoading(false);
  }

  useEffect(() => {
    if (area === 'health' && companies.length) void openHealthArea();
    // Carrega ao entrar na aba de saúde ou quando a lista de unidades chega.
    // Incluir a função (recriada a cada renderização) recarregaria sem parar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [area, companies.length]);

  const users = useMemo(() => {
    const source = remoteUsers ?? selected?.users.users ?? [];
    const term = search.trim().toLocaleLowerCase('pt-BR');
    if (!term || remoteUsers) return source;
    return source.filter((user) =>
      [user.fullName, user.username, user.email].some((value) =>
        String(value || '')
          .toLocaleLowerCase('pt-BR')
          .includes(term),
      ),
    );
  }, [remoteUsers, search, selected]);

  const alerts = selected?.alerts || [...(selected?.users.alertas || []), ...(selected?.reportings.alerts || [])];
  const paginatedUsers = users.slice((usersPage - 1) * usersPageSize, usersPage * usersPageSize);
  const originOptions = [
    ...new Set(
      [...(concessions[selectedUuid]?.reportings.items || []), ...(selected?.reportings.items || [])]
        .map((item) => item.origin)
        .filter((value): value is string => typeof value === 'string' && !!value.trim()),
    ),
  ].sort((a, b) => a.localeCompare(b, 'pt-BR'));

  useEffect(() => {
    setUsersPage(1);
  }, [search, selectedUuid, usersPageSize]);

  async function searchRemote() {
    if (!selected || !search.trim()) return;
    setSearching(true);
    setError('');
    try {
      setRemoteUsers(await searchKartadoUsers(selected.company.uuid, search.trim()));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Não foi possível pesquisar usuários.');
    } finally {
      setSearching(false);
    }
  }

  function openTab(nextTab: KartadoTab) {
    setTab(nextTab);
  }

  function withReportings(
    concession: KartadoConcessionDashboard,
    reportings: KartadoConcessionDashboard['reportings'],
  ): KartadoConcessionDashboard {
    const alerts = [...(concession.users.alertas || []), ...(reportings.alerts || [])];
    return {
      ...concession,
      reportings,
      alerts,
      summary: {
        ...concession.summary,
        apontamentosTotal: Number(reportings.counts.totalApi || 0),
        alertasTotal: alerts.length,
        alertasCriticos: alerts.filter((alert) => alert.severity === 'danger').length,
      },
    };
  }

  async function applyReportingFilters() {
    if (!selected) return;
    if (!dateFrom && !dateTo && !origin.trim()) {
      setFilteredConcession(null);
      setAppliedFilters(null);
      setReportingsError('');
      return;
    }
    if (dateFrom && dateTo && dateFrom > dateTo) {
      setReportingsError('A data inicial não pode ser posterior à data final.');
      return;
    }

    setReportingsLoading(true);
    setReportingsError('');
    try {
      const reportings = await loadKartadoReportings(selected.company.uuid, {
        foundAtAfter: dateFrom,
        foundAtBefore: dateTo,
        origin: origin.trim(),
      });
      setFilteredConcession(withReportings(concessions[selected.company.uuid] || selected, reportings));
      setAppliedFilters({ from: dateFrom, to: dateTo, origin: origin.trim() });
    } catch (reason) {
      setReportingsError(reason instanceof Error ? reason.message : 'Não foi possível aplicar os filtros.');
    } finally {
      setReportingsLoading(false);
    }
  }

  function clearReportingFilters() {
    setDateFrom('');
    setDateTo('');
    setOrigin('');
    setAppliedFilters(null);
    setFilteredConcession(null);
    setReportingsError('');
  }

  return (
    <section className="mt-6 space-y-5">
      <div className="rounded-[28px] border border-brand-100 bg-white px-6 py-7 shadow-soft md:px-8">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-brand-700">Sistema Kartado</p>
            <h2 className="mt-3 text-2xl font-semibold text-surface-900 md:text-3xl">Painel de auditoria</h2>
            <p className="mt-2 text-sm text-surface-700">
              Dados do Kartado por unidade. A consulta de apontamentos informa seu período e atualização.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => void refresh(true)}
              disabled={loading}
              className="rounded-2xl bg-brand-700 px-5 py-3 text-sm font-semibold text-white disabled:opacity-60"
            >
              {loading ? 'Carregando...' : 'Atualizar dados'}
            </button>
          </div>
        </div>
        {companies.length ? (
          <div className="mt-5">
            <div className="flex items-center justify-between gap-4 text-sm text-surface-700">
              <span>
                {completedCount} de {companies.length} unidades carregadas
              </span>
              {Object.keys(failedCompanies).length ? (
                <span className="font-semibold text-red-700">
                  {Object.keys(failedCompanies).length} indisponível(is)
                </span>
              ) : null}
            </div>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-brand-50">
              <div
                className="h-full rounded-full bg-brand-700 transition-all"
                style={{ width: `${Math.round((completedCount / companies.length) * 100)}%` }}
              />
            </div>
          </div>
        ) : null}
        {error ? (
          <p className="mt-5 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</p>
        ) : null}
      </div>

      {area === 'health' ? (
        <KartadoHealthPanel
          units={companies
            .map((company) => healthConcessions[company.uuid || company.id || ''])
            .filter((unit): unit is KartadoConcessionDashboard => Boolean(unit))}
          loading={healthLoading}
          completed={healthCompleted}
          total={companies.length}
        />
      ) : null}

      {area === 'audit' && companies.length ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <MetricCard label={usersLabel} value={totals.users} />
          <MetricCard label="Apontamentos" value={totals.reportings} />
          <MetricCard label="Alertas" value={totals.alerts} />
          <MetricCard label="Críticos" value={totals.critical} />
        </div>
      ) : null}

      {area === 'audit' ? <DataFreshness units={freshness} /> : null}

      {area === 'audit' && loadedConcessions.length ? (
        <div className="grid gap-5 xl:grid-cols-2">
          <ChartCard
            title={`${usersLabel} por unidade`}
            description="Comparativo das unidades já carregadas nesta atualização."
            data={[...usersByCompany].sort((a, b) => b.value - a.value)}
          />
          <ChartCard
            title="Apontamentos por unidade"
            description="Volume total de cada unidade carregada."
            data={[...reportingsByCompany].sort((a, b) => b.value - a.value)}
          />
        </div>
      ) : null}

      {area === 'audit' && companies.length ? (
        <div className="rounded-[28px] border border-brand-100 bg-white p-5 shadow-soft">
          <div className="flex flex-col gap-1">
            <h3 className="text-lg font-semibold text-surface-900">Unidades</h3>
            <p className="text-sm text-surface-700">Selecione uma unidade para consultar seus dados detalhados.</p>
          </div>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {companies.map((company) => {
              const uuid = company.uuid || company.id || '';
              const concession = concessions[uuid];
              const failure = failedCompanies[uuid];
              const isPending = !concession && !failure;
              return (
                <button
                  key={uuid}
                  type="button"
                  onClick={() => void selectCompany(company)}
                  disabled={isPending}
                  className={`rounded-2xl border p-4 text-left transition ${selectedUuid === uuid ? 'border-brand-700 bg-brand-50 ring-2 ring-brand-100' : 'border-brand-100 bg-white hover:border-brand-300 hover:bg-brand-50/50'} disabled:cursor-wait disabled:opacity-60`}
                >
                  <span className="block font-semibold text-surface-900">{company.name}</span>
                  <span className={`mt-2 block text-xs ${failure ? 'text-red-700' : 'text-surface-600'}`}>
                    {isPending
                      ? 'Carregando...'
                      : failure
                        ? 'Indisponível — clique para tentar novamente'
                        : `${formatNumber(Number(concession.summary.usuariosAtivos || 0))} usuários · ${formatNumber(Number(concession.summary.apontamentosTotal || 0))} apontamentos`}
                  </span>
                </button>
              );
            })}
            {INACTIVE_UNITS.map((name) => (
              <button
                key={name}
                type="button"
                disabled
                className="cursor-not-allowed rounded-2xl border border-surface-200 bg-surface-50 p-4 text-left"
              >
                <span className="block font-semibold text-surface-600">{name}</span>
                <span className="mt-2 inline-block rounded-full bg-surface-200 px-2 py-1 text-xs font-semibold text-surface-600">
                  Desativado
                </span>
                <span className="mt-2 block text-xs text-surface-600">
                  Obs.: Desativado devido à nova ferramenta Kartado - Obras.
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {area === 'audit' && selected && unitModalOpen ? (
        <UnitModal
          title={selected.company.name}
          onClose={() => setUnitModalOpen(false)}
          header={
            <>
              <label className="mb-3 flex flex-col gap-1 text-xs font-medium text-surface-700 sm:max-w-md">
                Trocar unidade
                <select
                  value={selectedUuid}
                  disabled={loading || reportingsLoading || searching}
                  onChange={(event) => {
                    const company = companies.find((item) => (item.uuid || item.id || '') === event.target.value);
                    if (company) void selectCompany(company);
                  }}
                  className="min-w-0 rounded-xl border border-brand-100 bg-white px-3 py-2 text-sm disabled:opacity-50"
                >
                  {companies.map((company) => {
                    const uuid = company.uuid || company.id || '';
                    return (
                      <option key={uuid} value={uuid} disabled={!concessions[uuid]}>
                        {company.name}
                      </option>
                    );
                  })}
                </select>
              </label>
              <nav className="flex gap-2 overflow-x-auto" aria-label="Navegação Kartado">
                {tabs.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={tab === item.id ? 'page' : undefined}
                    onClick={() => void openTab(item.id)}
                    className={`shrink-0 rounded-2xl px-4 py-3 text-sm font-semibold ${tab === item.id ? 'bg-brand-700 text-white' : 'text-surface-700 hover:bg-brand-50'}`}
                  >
                    {item.label}
                  </button>
                ))}
              </nav>
            </>
          }
        >
          {error ? (
            <p role="alert" className="mb-4 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
              {error}
            </p>
          ) : null}
          {loading && !detailedCompanies.has(selectedUuid) ? (
            <p role="status" className="mb-4 rounded-2xl bg-brand-50 p-4 text-sm font-medium text-brand-700">
              Carregando dados completos de {selected.company.name}...
            </p>
          ) : null}

          {tab !== 'reportings' && tab !== 'inventory' && tab !== 'assets' ? (
            <div className="mt-5 rounded-2xl border border-brand-100 bg-brand-50/50 p-4">
              <div className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold text-surface-900">Filtrar apontamentos por data e origem</h3>
                <p className="text-xs text-surface-600">
                  Combine a origem com a data em que o apontamento foi encontrado para atualizar totais, gráficos, lista
                  e alertas da unidade selecionada.
                </p>
              </div>
              <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
                <label className="flex flex-1 flex-col gap-1 text-xs font-medium text-surface-700">
                  De
                  <input
                    type="date"
                    value={dateFrom}
                    max={dateTo || undefined}
                    onChange={(event) => setDateFrom(event.target.value)}
                    className="rounded-xl border border-brand-100 bg-white px-3 py-2.5 text-sm text-surface-900"
                  />
                </label>
                <label className="flex flex-1 flex-col gap-1 text-xs font-medium text-surface-700">
                  Até
                  <input
                    type="date"
                    value={dateTo}
                    min={dateFrom || undefined}
                    onChange={(event) => setDateTo(event.target.value)}
                    className="rounded-xl border border-brand-100 bg-white px-3 py-2.5 text-sm text-surface-900"
                  />
                </label>
                <label className="flex flex-1 flex-col gap-1 text-xs font-medium text-surface-700">
                  Origem
                  <input
                    list="kartado-origins"
                    value={origin}
                    onChange={(event) => setOrigin(event.target.value)}
                    placeholder="Todas as origens"
                    aria-describedby="kartado-origin-help"
                    className="min-w-0 rounded-xl border border-brand-100 bg-white px-3 py-2.5 text-sm text-surface-900"
                  />
                  <datalist id="kartado-origins">
                    {originOptions.map((value) => (
                      <option key={value} value={value} />
                    ))}
                  </datalist>
                </label>
                <button
                  type="button"
                  onClick={() => void applyReportingFilters()}
                  disabled={
                    (loading && !detailedCompanies.has(selectedUuid)) ||
                    reportingsLoading ||
                    (!dateFrom && !dateTo && !origin.trim())
                  }
                  className="rounded-xl bg-brand-700 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
                >
                  {reportingsLoading ? 'Consultando...' : 'Aplicar filtros'}
                </button>
                {appliedFilters ? (
                  <button
                    type="button"
                    onClick={clearReportingFilters}
                    disabled={reportingsLoading}
                    className="rounded-xl border border-brand-200 bg-white px-4 py-2.5 text-sm font-semibold text-brand-700 disabled:opacity-50"
                  >
                    Limpar
                  </button>
                ) : null}
              </div>
              <p id="kartado-origin-help" className="mt-3 text-xs text-surface-600">
                Selecione uma sugestão ou informe a origem como registrada no Kartado. As sugestões vêm dos registros
                carregados; deixe vazio para consultar todas.
              </p>
              {appliedFilters ? (
                <p className="mt-3 text-xs font-medium text-brand-700">
                  Filtros aplicados: {appliedFilters.from || 'início da base'} até{' '}
                  {appliedFilters.to || 'sem data final'} · Origem: {appliedFilters.origin || 'Todas'}.
                </p>
              ) : null}
              {selected.reportings.items.length < Number(selected.reportings.counts.totalApi || 0) ? (
                <p className="mt-3 text-xs text-surface-600">
                  Consulta parcial: {formatNumber(selected.reportings.items.length)} de{' '}
                  {formatNumber(Number(selected.reportings.counts.totalApi))} apontamentos. A evolução temporal
                  considera o histórico completo. Os gráficos por tipo e rodovia usam os registros carregados. Refine o
                  período e a origem para reduzir o resultado.
                </p>
              ) : null}
              {reportingsError ? (
                <p className="mt-3 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                  {reportingsError}
                </p>
              ) : null}
            </div>
          ) : null}

          {tab === 'tickets' ? <KartadoTicketsPage key={selected.company.uuid} unit={selected.company} /> : null}
          {tab === 'overview' ? (
            <div className="mt-5 space-y-5">
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <MetricCard label="Concessão" value={selected.company.name} />
                <MetricCard label="Usuários" value={Number(selected.summary.usuariosAtivos || 0)} />
                <MetricCard label="Apontamentos" value={Number(selected.summary.apontamentosTotal || 0)} />
                <MetricCard
                  label={appliedFilters ? 'Saúde geral' : 'Saúde'}
                  value={
                    selected.summary.saudeScore == null
                      ? loading
                        ? 'Carregando…'
                        : 'Indisponível'
                      : `${Number(selected.summary.saudeScore)}/100`
                  }
                />
              </div>
              {!appliedFilters ? (
                <div className="grid gap-4 sm:grid-cols-2">
                  <button type="button" className="text-left" onClick={() => openTab('inventory')}>
                    <MetricCard
                      label="Inventário"
                      value={
                        selected.summary.inventarioRegistrosTotal == null
                          ? 'Indisponível'
                          : Number(selected.summary.inventarioRegistrosTotal)
                      }
                    />
                  </button>
                  <button type="button" className="text-left" onClick={() => openTab('assets')}>
                    <MetricCard
                      label="Ativos cadastrados"
                      value={
                        selected.summary.ativosTotal == null ? 'Indisponível' : Number(selected.summary.ativosTotal)
                      }
                    />
                  </button>
                </div>
              ) : null}
              <KartadoUnitMap key={selectedUuid} company={selectedUuid} name={selected.company.name} />
              <KartadoReportingTrends
                key={`trends-${selectedUuid}`}
                company={selectedUuid}
                aggregated={selected.databricks}
              />
              {fromDatabricks ? (
                <>
                  <KartadoUnitRdo key={`rdo-${selectedUuid}`} company={selectedUuid} />
                  <KartadoUnitContracts key={`contratos-${selectedUuid}`} company={selectedUuid} />
                </>
              ) : null}
              <div className="grid gap-5 xl:grid-cols-2">
                <ChartCard
                  title="Perfil dos usuários"
                  description="Distribuição dos usuários retornados para a unidade."
                  data={[
                    { label: 'Internos', value: Number(selected.users.counts.internos || 0) },
                    { label: 'Terceiros', value: Number(selected.users.counts.terceiros || 0) },
                    { label: 'Supervisores', value: Number(selected.users.counts.supervisores || 0) },
                  ]}
                />
                <ChartCard
                  title="Apontamentos por status"
                  description={
                    fromDatabricks
                      ? 'Status de todas as monitorações da unidade (status do serviço na Kartado).'
                      : 'Distribuição baseada nos registros retornados pela API.'
                  }
                  data={(selected.reportings.byStatus || []).map((item) => ({ label: item.name, value: item.count }))}
                />
                <ChartCard
                  title="Apontamentos por tipo"
                  description="Principais tipos de ocorrência encontrados na unidade."
                  data={(selected.reportings.byType || []).map((item) => ({ label: item.name, value: item.count }))}
                />
                <ChartCard
                  title="Apontamentos por rodovia"
                  description="Rodovias com maior volume na amostra retornada."
                  data={(selected.reportings.byRoad || []).map((item) => ({ label: item.name, value: item.count }))}
                />
              </div>
              <p className="rounded-2xl border border-brand-100 bg-brand-50 px-4 py-3 text-sm text-surface-700">
                {fromDatabricks
                  ? 'Usuários e equipes contam quem registrou apontamentos nos últimos 30 dias: a base da Kartado não traz o cadastro completo nem o histórico de login.'
                  : 'A API do Kartado não disponibiliza o histórico de login dos usuários; por isso, o painel não calcula inatividade por último acesso.'}
              </p>
            </div>
          ) : null}

          {tab === 'users' ? (
            <div className="mt-5">
              <div className="flex flex-col gap-3 sm:flex-row">
                <input
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setRemoteUsers(null);
                  }}
                  placeholder={fromDatabricks ? 'Buscar por nome' : 'Buscar por nome, usuário ou e-mail'}
                  className="min-w-0 flex-1 rounded-2xl border border-brand-100 px-4 py-3 text-sm"
                />
                <button
                  type="button"
                  onClick={() => void searchRemote()}
                  disabled={!search.trim() || searching}
                  className="rounded-2xl border border-brand-200 px-4 py-3 text-sm font-semibold text-brand-700 disabled:opacity-50"
                >
                  {searching ? 'Buscando...' : fromDatabricks ? 'Buscar' : 'Buscar na API'}
                </button>
              </div>
              <div className="mt-4 overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <thead className="border-b border-brand-100 text-xs uppercase tracking-wide text-surface-600">
                    {fromDatabricks ? (
                      <tr>
                        <th className="p-3">Nome</th>
                        <th className="p-3">Equipes</th>
                        <th className="p-3">Registros (30 dias)</th>
                        <th className="p-3">Última atividade</th>
                      </tr>
                    ) : (
                      <tr>
                        <th className="p-3">Risco</th>
                        <th className="p-3">Nome</th>
                        <th className="p-3">Usuário</th>
                        <th className="p-3">E-mail</th>
                        <th className="p-3">Expiração</th>
                      </tr>
                    )}
                  </thead>
                  <tbody>
                    {paginatedUsers.map((user, index) =>
                      user.activityOnly ? (
                        <tr key={user.id || index} className="border-b border-brand-50">
                          <td className="p-3 font-medium text-surface-900">{user.fullName || '—'}</td>
                          <td className="p-3" title={user.equipes?.join(', ') || undefined}>
                            {user.equipes?.length
                              ? `${user.equipes.slice(0, 3).join(', ')}${user.equipes.length > 3 ? ` +${user.equipes.length - 3}` : ''}`
                              : '—'}
                          </td>
                          <td className="p-3">{formatNumber(Number(user.registros || 0))}</td>
                          <td className="p-3">{user.ultimaAtividade ? formatDataAte(user.ultimaAtividade) : '—'}</td>
                        </tr>
                      ) : (
                        <tr key={user.id || index} className="border-b border-brand-50">
                          <td className="p-3">{riskLabel(user)}</td>
                          <td className="p-3 font-medium text-surface-900">{user.fullName || '—'}</td>
                          <td className="p-3">{user.username || '—'}</td>
                          <td className="p-3">{user.email || '—'}</td>
                          <td className="p-3">{user.expirationDate || '—'}</td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>
              </div>
              <Pagination
                page={usersPage}
                pageSize={usersPageSize}
                total={users.length}
                onPageChange={setUsersPage}
                onPageSizeChange={setUsersPageSize}
              />
            </div>
          ) : null}

          {tab === 'reportings' ? (
            <KartadoUnitReportings key={selectedUuid} company={selectedUuid} name={selected.company.name} />
          ) : null}
          {tab === 'inventory' ? (
            <KartadoUnitReportings
              key={`${selectedUuid}:inventory`}
              company={selectedUuid}
              name={selected.company.name}
              kind="inventory"
            />
          ) : null}
          {tab === 'assets' ? (
            <KartadoInventory
              key={selectedUuid}
              company={selectedUuid}
              name={selected.company.name}
              cache={inventoryCache}
            />
          ) : null}

          {tab === 'alerts' ? (
            <div className="mt-5 grid gap-3">
              {alerts.length ? (
                alerts.map((alert) => (
                  <article key={alert.id} className="rounded-2xl border border-brand-100 bg-brand-50/50 p-4">
                    <div className="flex justify-between gap-4">
                      <h3 className="font-semibold text-surface-900">{alert.title}</h3>
                      <span className="text-sm font-semibold text-brand-700">{alert.count ?? ''}</span>
                    </div>
                    {alert.desc ? <p className="mt-2 text-sm text-surface-700">{alert.desc}</p> : null}
                    {alert.action ? (
                      <p className="mt-2 text-xs font-medium text-brand-700">Ação: {alert.action}</p>
                    ) : null}
                    <AlertDetails
                      alert={alert}
                      users={selected.users.users || []}
                      reportings={selected.reportings.items || []}
                    />
                  </article>
                ))
              ) : (
                <p className="p-4 text-sm text-surface-700">Nenhum alerta para esta concessão.</p>
              )}
            </div>
          ) : null}
        </UnitModal>
      ) : null}
    </section>
  );
}
