import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { KartadoTrendBars } from '@/components/KartadoTrendBars';
import { PropellerSiteDetail } from '@/components/PropellerSiteDetail';
import { TicketKpiCard } from '@/components/TicketKpiCard';
import {
  fetchPropellerState,
  formatBytes,
  formatDate,
  formatHours,
  formatPercent,
  PRODUCT_LABELS,
  refreshPropeller,
  STATUS_COLORS,
  STATUS_LABELS,
  type PropellerProduct,
  type PropellerSiteStatus,
  type PropellerState,
} from '@/services/propellerService';

const SitesMap = lazy(() => import('@/components/PropellerSitesMap'));
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const number = (value: number, digits = 0) => value.toLocaleString('pt-BR', { maximumFractionDigits: digits });
type StatusFilter = 'all' | PropellerSiteStatus;
const PRODUCT_ORDER: PropellerProduct[] = ['orthophoto', 'terrain_dsm', 'pointcloud', 'terrain_dtm', 'gcp'];
const PRODUCT_HELP: Record<PropellerProduct, string> = {
  orthophoto: 'Imagem aérea corrigida, base para medições em planta.',
  terrain_dsm: 'Superfície com tudo o que está sobre o terreno (vegetação, estruturas).',
  pointcloud: 'Pontos 3D do levantamento, usados em volumes e seções.',
  terrain_dtm: 'Terreno sem vegetação e estruturas; necessário para topografia e terraplenagem.',
  gcp: 'Pontos de controle em campo; sem eles a precisão absoluta do levantamento é menor.',
};

function Section({
  id,
  title,
  subtitle,
  children,
}: {
  id?: string;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      className="mt-6 scroll-mt-4 rounded-[24px] border border-brand-100 bg-white p-5 shadow-soft md:p-6"
    >
      <h3 className="text-lg font-semibold text-surface-900">{title}</h3>
      {subtitle ? <p className="mt-1 text-sm text-surface-700">{subtitle}</p> : null}
      {children}
    </section>
  );
}

function StatusDot({ status }: { status: PropellerSiteStatus }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span
        aria-hidden="true"
        className="h-2.5 w-2.5 rounded-full"
        style={{ backgroundColor: STATUS_COLORS[status] }}
      />
      {STATUS_LABELS[status]}
    </span>
  );
}

function variation(current: number, previous: number) {
  if (!previous)
    return current ? 'sem voos no mesmo período do mês anterior' : 'igual ao mesmo período do mês anterior';
  const pct = Math.round(((current - previous) / previous) * 100);
  return `${pct > 0 ? '+' : ''}${pct}% vs. mesmo período do mês anterior (${number(previous)})`;
}

export function PropellerPage({ canManage }: { canManage: boolean }) {
  const [state, setState] = useState<PropellerState | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [group, setGroup] = useState('all');
  const [showEmpty, setShowEmpty] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const load = useCallback(
    () =>
      fetchPropellerState()
        .then((next) => {
          setState(next);
          setError('');
        })
        .catch((cause: unknown) =>
          setError(cause instanceof Error ? cause.message : 'Falha ao carregar os dados da Propeller.'),
        ),
    [],
  );

  // Carga inicial e, enquanto a coleta roda no servidor, nova consulta a cada 5 s.
  const running = state?.running ?? false;
  useEffect(() => {
    if (!running) {
      void load();
      return;
    }
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [running, load]);

  const summary = state?.summary ?? null;
  const selectedSite = summary?.sites.find((site) => site.id === selectedId) ?? null;

  const scrollTo = (id: string) =>
    requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));

  // Da tabela, leva a tela até o painel do site; do mapa, mantém o mapa à vista.
  function selectFromTable(id: string) {
    setSelectedId(id);
    scrollTo('propeller-site-detail');
  }

  function showGroup(name: string, nextStatus: StatusFilter = 'all') {
    setGroup(name);
    setStatus(nextStatus);
    setShowEmpty(nextStatus === 'empty');
    scrollTo('propeller-sites');
  }

  const filtered = useMemo(() => {
    if (!summary) return [];
    const term = search.trim().toLocaleLowerCase('pt-BR');
    return summary.sites.filter(
      (site) =>
        (showEmpty || status === 'empty' || site.status !== 'empty') &&
        (status === 'all' || site.status === status) &&
        (group === 'all' || site.group === group) &&
        (!term || site.name.toLocaleLowerCase('pt-BR').includes(term)),
    );
  }, [summary, search, status, group, showEmpty]);

  const monthly = useMemo(
    () =>
      (summary?.monthly ?? []).map((m) => {
        const [year, month] = m.month.split('-');
        return {
          key: m.month,
          label: `${MONTHS[Number(month) - 1]}/${year.slice(2)}`,
          full: `${MONTHS[Number(month) - 1]} de ${year}`,
          value: m.surveys,
          value2: m.sites,
        };
      }),
    [summary],
  );

  async function handleRefresh() {
    try {
      setState(await refreshPropeller());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Falha ao solicitar a atualização.');
    }
  }

  if (error && !state) {
    return (
      <div
        role="alert"
        className="mt-6 rounded-[24px] border border-rose-200 bg-rose-50 px-6 py-5 text-sm text-rose-800"
      >
        {error}
      </div>
    );
  }

  if (state && !state.configured) {
    return (
      <div className="mt-6 rounded-[24px] border border-yellow-200 bg-yellow-50 px-6 py-5 text-sm text-yellow-800">
        A integração com a Propeller não está configurada no servidor (variável PROPELLER_TOKEN).
      </div>
    );
  }

  if (!summary) {
    const p = state?.progress;
    return (
      <div
        role="status"
        className="mt-6 rounded-[24px] border border-brand-100 bg-white px-6 py-5 text-sm text-surface-700 shadow-soft"
      >
        {state?.error && !state.running
          ? `A última coleta falhou: ${state.error}`
          : `Coletando dados da Propeller pela primeira vez${p ? ` — ${p.organization}: ${p.done} de ${p.total} sites` : ''}. Isso leva alguns minutos.`}
      </div>
    );
  }

  const { kpis, rules } = summary;
  const quality = kpis.quality12m;

  return (
    <div className="mt-6">
      <div className="flex flex-col gap-3 rounded-[24px] border border-brand-100 bg-white px-5 py-4 text-sm text-surface-700 shadow-soft md:flex-row md:items-center md:justify-between">
        <div>
          <p>
            <span className="font-semibold text-surface-900">Organização:</span> {summary.organizations.join(', ')}
            {summary.deniedOrganizations.length ? (
              <span className="text-surface-600"> · sem acesso via API: {summary.deniedOrganizations.join(', ')}</span>
            ) : null}
          </p>
          <p className="mt-1 text-xs text-surface-600">
            Atualizado em {new Date(summary.collectedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}
            {state?.running ? ' · atualizando agora…' : ''}
            {state?.error ? ` · última tentativa falhou: ${state.error}` : ''}
          </p>
        </div>
        {canManage ? (
          <button
            type="button"
            disabled={state?.running}
            onClick={() => void handleRefresh()}
            className="rounded-xl bg-brand-700 px-4 py-2 text-xs font-semibold text-white transition hover:bg-brand-800 disabled:opacity-50"
          >
            {state?.running ? 'Atualizando…' : 'Atualizar agora'}
          </button>
        ) : null}
      </div>

      <h3 className="mt-6 text-sm font-semibold uppercase tracking-[0.16em] text-brand-700">Situação dos sites</h3>
      <p className="mt-1 text-xs text-surface-600">
        Sites recorrentes (voos espalhados por {rules.recurringMinSpanDays} dias ou mais) são avaliados pela cadência do
        próprio site: em dia até {number(rules.okFactor, 1)}× o intervalo habitual entre voos (mínimo {rules.okFloor},
        máximo {rules.okCap} dias), atenção até {number(rules.attentionFactor)}× (mínimo {rules.attentionFloor}, máximo{' '}
        {rules.attentionCap} dias). Sem voo há mais de {rules.inactiveDays} dias, o site fica inativo. Sites com um
        único dia de voo ou campanha curta são pontuais e não geram alerta.
      </p>
      <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        <TicketKpiCard
          title="Sites ativos"
          value={number(kpis.sitesWithSurveys)}
          helperText={`Com levantamento: ${number(kpis.sitesRecurring)} recorrentes e ${number(kpis.sitesSingle)} pontuais`}
        />
        <TicketKpiCard
          title="Recorrentes em dia"
          value={`${number(kpis.sitesOk)} de ${number(kpis.sitesRecurring)}`}
          helperText="Voo dentro da cadência habitual"
          tone="good"
        />
        <TicketKpiCard
          title="Recorrentes em atenção"
          value={number(kpis.sitesAttention)}
          helperText="Voo passou de 1,5× a cadência"
          tone="attention"
        />
        <TicketKpiCard
          title="Recorrentes atrasados"
          value={number(kpis.sitesLate)}
          helperText="Voo passou de 2× a cadência"
          tone="warning"
        />
        <TicketKpiCard
          title="Recorrentes inativos"
          value={number(kpis.sitesInactive)}
          helperText={`Pararam de ser voados (mais de ${rules.inactiveDays} dias)`}
        />
        <TicketKpiCard
          title="Sites pontuais"
          value={number(kpis.sitesSingle)}
          helperText="Um dia de voo ou campanha curta"
        />
      </div>

      <h3 className="mt-6 text-sm font-semibold uppercase tracking-[0.16em] text-brand-700">Produção e dados</h3>
      <div className="mt-3 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <TicketKpiCard
          title="Levantamentos no mês"
          value={number(kpis.surveysThisMonth)}
          helperText={`${variation(kpis.surveysThisMonth, kpis.surveysPrevMonthSamePeriod)} · média mensal ${number(kpis.surveysMonthlyAvg ?? 0, 1)}`}
        />
        <TicketKpiCard
          title="Voo → envio"
          value={formatHours(kpis.medianSubmitHours)}
          helperText="Mediana entre o voo e o envio dos dados à Propeller (últimos 90 dias)"
        />
        <TicketKpiCard
          title="Volume armazenado"
          value={formatBytes(kpis.totalBytes)}
          helperText={`Produtos de ${number(kpis.surveysTotal - kpis.surveysWithoutFiles)} levantamentos${kpis.surveysWithoutFiles ? ` · ${number(kpis.surveysWithoutFiles)} sem leitura` : ''}`}
        />
      </div>

      <Section
        title="Levantamentos por mês"
        subtitle="Voos capturados nos últimos 12 meses e quantos sites distintos foram voados."
      >
        <KartadoTrendBars
          points={monthly}
          ariaLabel="Levantamentos por mês"
          column="Mês"
          series="Levantamentos"
          series2="Sites voados"
          average={(value) => `média ${value}`}
        />
      </Section>

      <Section
        title="Sites ativos por rodovia / frente"
        subtitle="Agrupamento automático pelo nome do site. Clique num grupo ou status para ver os sites. Sites cadastrados sem nenhum voo aparecem à parte, sem entrar na situação do grupo."
      >
        <div className="mt-4 overflow-x-auto rounded-2xl border border-brand-100">
          <table className="w-full min-w-[820px] text-left text-sm">
            <caption className="sr-only">Sites ativos por rodovia ou frente</caption>
            <thead className="bg-brand-50 text-xs uppercase tracking-wide text-surface-700">
              <tr>
                <th scope="col" className="p-3">
                  Grupo
                </th>
                <th scope="col" className="p-3 text-right">
                  Sites ativos
                </th>
                <th scope="col" className="p-3">
                  Recorrentes
                </th>
                <th scope="col" className="p-3 text-right">
                  Pontuais
                </th>
                <th scope="col" className="p-3 text-right">
                  Voos (12 meses)
                </th>
                <th scope="col" className="p-3">
                  Último voo
                </th>
                <th scope="col" className="p-3 text-right">
                  Cadastrados sem voo
                </th>
              </tr>
            </thead>
            <tbody>
              {summary.groups.map((g) => {
                const empty = g.sites - g.withSurveys;
                return (
                  <tr key={g.group} className="border-t border-brand-50 hover:bg-brand-50/60">
                    <td className="p-3 font-medium">
                      <button
                        type="button"
                        className="text-left text-brand-700 hover:underline"
                        onClick={() => showGroup(g.group)}
                      >
                        {g.group}
                      </button>
                    </td>
                    <td className="p-3 text-right font-semibold tabular-nums">{number(g.withSurveys)}</td>
                    <td className="p-3">
                      {g.recurring ? (
                        <span className="flex flex-wrap gap-3 text-xs">
                          {(['ok', 'attention', 'late', 'inactive'] as const).map((s) =>
                            g[s] ? (
                              <button
                                key={s}
                                type="button"
                                className="hover:underline"
                                onClick={() => showGroup(g.group, s)}
                              >
                                <StatusDot status={s} /> {number(g[s])}
                              </button>
                            ) : null,
                          )}
                        </span>
                      ) : (
                        <span className="text-surface-600">—</span>
                      )}
                    </td>
                    <td className="p-3 text-right tabular-nums">{number(g.single)}</td>
                    <td className="p-3 text-right tabular-nums">{number(g.surveys12m)}</td>
                    <td className="p-3 tabular-nums">{formatDate(g.lastCaptured)}</td>
                    <td className="p-3 text-right tabular-nums text-surface-600">
                      {empty ? (
                        <button
                          type="button"
                          className="underline hover:text-brand-700"
                          onClick={() => showGroup(g.group, 'empty')}
                        >
                          {number(empty)}
                        </button>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Section>

      <Section
        title="Qualidade dos produtos (últimos 12 meses)"
        subtitle={`Quantos dos ${number(quality.base)} levantamentos processados pela Propeller geraram cada produto. Levantamentos pré-processados ficam de fora.`}
      >
        <ul className="mt-4 space-y-3">
          {PRODUCT_ORDER.map((product) => {
            const value = quality.products[product];
            const pct = quality.base ? value / quality.base : 0;
            const tone = pct >= 0.9 ? 'bg-brand-600' : pct >= 0.6 ? 'bg-amber-500' : 'bg-rose-500';
            return (
              <li key={product} className="grid items-center gap-2 md:grid-cols-[220px_1fr_150px]">
                <div>
                  <p className="text-sm font-semibold text-surface-900">{PRODUCT_LABELS[product]}</p>
                  <p className="text-xs text-surface-600">{PRODUCT_HELP[product]}</p>
                </div>
                <div className="h-3 overflow-hidden rounded-full bg-surface-100" aria-hidden="true">
                  <div className={`h-full rounded-full ${tone}`} style={{ width: `${pct * 100}%` }} />
                </div>
                <p className="text-sm tabular-nums text-surface-800 md:text-right">
                  <strong>{formatPercent(value, quality.base)}</strong> ({number(value)} de {number(quality.base)})
                </p>
              </li>
            );
          })}
        </ul>
      </Section>

      <Section
        id="propeller-sites"
        title="Sites"
        subtitle="Ordenados por gravidade: atrasados primeiro. Selecione um site no mapa ou na tabela para ver o histórico e os produtos de cada voo."
      >
        <div className="mt-4 flex flex-col gap-3 md:flex-row md:flex-wrap md:items-center">
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Buscar site (ex.: SP-310, Lote 21, TH-16)"
            aria-label="Buscar site"
            className="w-full rounded-xl border border-brand-100 px-3 py-2 text-sm md:max-w-xs"
          />
          <select
            value={group}
            onChange={(event) => setGroup(event.target.value)}
            aria-label="Filtrar por rodovia ou frente"
            className="rounded-xl border border-brand-100 px-3 py-2 text-sm"
          >
            <option value="all">Todas as rodovias/frentes</option>
            {summary.groups.map((g) => (
              <option key={g.group} value={g.group}>
                {g.group}
              </option>
            ))}
          </select>
          <select
            value={status}
            onChange={(event) => setStatus(event.target.value as StatusFilter)}
            aria-label="Filtrar por status"
            className="rounded-xl border border-brand-100 px-3 py-2 text-sm"
          >
            <option value="all">Todos os status</option>
            {(Object.keys(STATUS_LABELS) as PropellerSiteStatus[]).map((value) => (
              <option key={value} value={value}>
                {STATUS_LABELS[value]}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-sm text-surface-700">
            <input type="checkbox" checked={showEmpty} onChange={(event) => setShowEmpty(event.target.checked)} />
            Mostrar sites sem levantamento ({number(kpis.sitesEmpty)})
          </label>
          {group !== 'all' || status !== 'all' || search ? (
            <button
              type="button"
              className="text-sm font-semibold text-brand-700 hover:underline"
              onClick={() => {
                setGroup('all');
                setStatus('all');
                setSearch('');
              }}
            >
              Limpar filtros
            </button>
          ) : null}
        </div>

        <div className="mt-4">
          <Suspense fallback={<div className="h-[420px] rounded-2xl bg-surface-50" />}>
            <SitesMap sites={filtered} selectedId={selectedId} onSelect={setSelectedId} />
          </Suspense>
        </div>

        <div id="propeller-site-detail" className="scroll-mt-4">
          {selectedSite ? (
            <PropellerSiteDetail
              key={selectedSite.id}
              site={selectedSite}
              referenceDate={summary.collectedAt}
              onClose={() => setSelectedId(null)}
            />
          ) : (
            <p className="mt-4 rounded-2xl bg-surface-50 px-4 py-3 text-sm text-surface-700">
              Selecione um site no mapa ou na tabela para ver o histórico de levantamentos.
            </p>
          )}
        </div>

        <div className="mt-5 max-h-[560px] overflow-auto rounded-2xl border border-brand-100">
          <table className="w-full min-w-[940px] text-left text-sm">
            <caption className="sr-only">Sites da Propeller e situação dos levantamentos</caption>
            <thead className="sticky top-0 bg-brand-50 text-xs uppercase tracking-wide text-surface-700">
              <tr>
                <th scope="col" className="p-3">
                  Site
                </th>
                <th scope="col" className="p-3">
                  Grupo
                </th>
                <th scope="col" className="p-3">
                  Status
                </th>
                <th scope="col" className="p-3">
                  Último voo
                </th>
                <th scope="col" className="p-3 text-right">
                  Dias
                </th>
                <th scope="col" className="p-3 text-right">
                  Cadência
                </th>
                <th scope="col" className="p-3 text-right">
                  Levantamentos
                </th>
                <th scope="col" className="p-3 text-right">
                  Volume
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((site) => (
                <tr
                  key={site.id}
                  onClick={() => selectFromTable(site.id)}
                  className={`cursor-pointer border-t border-brand-50 hover:bg-brand-50/60 ${selectedId === site.id ? 'bg-brand-50' : ''}`}
                >
                  <td className="p-3 font-medium text-surface-900">
                    <button
                      type="button"
                      className="text-left hover:underline"
                      onClick={(event) => {
                        event.stopPropagation();
                        selectFromTable(site.id);
                      }}
                    >
                      {site.name}
                    </button>
                  </td>
                  <td className="whitespace-nowrap p-3 text-surface-700">{site.group}</td>
                  <td
                    className="p-3"
                    title={
                      site.limits
                        ? `Em dia até ${site.limits.ok} dias, atenção até ${site.limits.attention} dias`
                        : undefined
                    }
                  >
                    <StatusDot status={site.status} />
                  </td>
                  <td className="p-3 tabular-nums">{formatDate(site.lastCaptured)}</td>
                  <td className="p-3 text-right tabular-nums">{site.daysSinceLast ?? '—'}</td>
                  <td className="p-3 text-right tabular-nums">
                    {site.cadenceDays != null ? `${number(site.cadenceDays, site.cadenceDays < 10 ? 1 : 0)} d` : '—'}
                  </td>
                  <td className="p-3 text-right tabular-nums">{number(site.surveys)}</td>
                  <td className="p-3 text-right tabular-nums">{formatBytes(site.totalBytes)}</td>
                </tr>
              ))}
              {!filtered.length ? (
                <tr>
                  <td colSpan={8} className="p-6 text-center text-surface-600">
                    Nenhum site encontrado com esses filtros.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-surface-600">
          {number(filtered.length)} site(s) exibido(s). Cadência = intervalo habitual entre voos (mediana).
        </p>
      </Section>

      <Section
        id="propeller-cadastro"
        title="Organização do cadastro"
        subtitle="Itens para a equipe de topografia revisar na Propeller: sites que nunca receberam voo e nomes provisórios ou duplicados."
      >
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <TicketKpiCard
            title="Sites sem nenhum voo"
            value={number(kpis.sitesEmpty)}
            helperText={`${number(kpis.sitesEmptyOld)} criados há mais de 90 dias · avaliar se devem ser apagados, unificados ou mantidos`}
            tone={kpis.sitesEmptyOld ? 'attention' : 'default'}
          />
          <TicketKpiCard
            title="Cadastros a revisar"
            value={number(kpis.reviewCount)}
            helperText="Nomes provisórios ou possíveis duplicados (lista abaixo)"
            tone={kpis.reviewCount ? 'attention' : 'default'}
          />
        </div>
        {kpis.sitesEmpty ? (
          <button
            type="button"
            className="mt-3 text-sm font-semibold text-brand-700 hover:underline"
            onClick={() => showGroup('all', 'empty')}
          >
            Ver os {number(kpis.sitesEmpty)} sites sem voo na tabela →
          </button>
        ) : null}
        <h4 className="mt-5 text-sm font-semibold text-surface-900">Cadastros a revisar</h4>
        {summary.review.length ? (
          <ul className="mt-4 divide-y divide-brand-50 rounded-2xl border border-brand-100">
            {summary.review.map((item) => (
              <li
                key={item.id}
                className="flex flex-col gap-1 px-4 py-3 md:flex-row md:items-center md:justify-between"
              >
                <div>
                  <button
                    type="button"
                    className="text-left text-sm font-semibold text-brand-700 hover:underline"
                    onClick={() => {
                      setGroup('all');
                      setStatus('all');
                      setShowEmpty(true);
                      setSearch('');
                      selectFromTable(item.id);
                    }}
                  >
                    {item.name}
                  </button>
                  <p className="text-xs text-surface-600">
                    {item.group} · {number(item.surveys)} levantamento(s)
                  </p>
                </div>
                <ul className="flex flex-wrap gap-2 md:justify-end">
                  {item.reasons.map((reason) => (
                    <li key={reason} className="rounded-full bg-yellow-50 px-2.5 py-1 text-xs text-yellow-800">
                      {reason}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-4 text-sm text-surface-700">Nenhum cadastro a revisar.</p>
        )}
      </Section>
    </div>
  );
}
