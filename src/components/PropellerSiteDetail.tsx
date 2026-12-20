import { Fragment, lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { KartadoTrendBars } from '@/components/KartadoTrendBars';
import {
  fetchSurveyFiles,
  FILE_TYPE_LABELS,
  formatBytes,
  formatDate,
  formatHours,
  formatPercent,
  PRODUCT_LABELS,
  STATUS_COLORS,
  STATUS_LABELS,
  SURVEY_TYPE_LABELS,
  type PropellerFile,
  type PropellerProduct,
  type PropellerSite,
  type PropellerSurvey,
} from '@/services/propellerService';

const SurveyMap = lazy(() => import('@/components/PropellerSurveyMap'));
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const number = (value: number, digits = 0) => value.toLocaleString('pt-BR', { maximumFractionDigits: digits });

function formatDays(days: number | null) {
  if (days == null) return '—';
  if (days < 1) return 'mesmo dia';
  return `${number(days, days < 10 ? 1 : 0)} dias`;
}

function Fact({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-2xl border border-brand-100 bg-brand-50/40 px-4 py-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-surface-600">{label}</p>
      <p className="mt-1 text-lg font-semibold text-surface-900">{value}</p>
      {hint ? <p className="mt-0.5 text-xs text-surface-600">{hint}</p> : null}
    </div>
  );
}

// Produtos principais de cada voo; os ausentes aparecem riscados (ex.: voo sem GCP).
const KEY_PRODUCTS: PropellerProduct[] = ['orthophoto', 'terrain_dsm', 'pointcloud', 'terrain_dtm', 'gcp'];
const SHORT: Record<PropellerProduct, string> = {
  orthophoto: 'Orto',
  terrain_dsm: 'MDS',
  pointcloud: 'Nuvem',
  terrain_dtm: 'MDT',
  gcp: 'GCP',
};

function ProductBadges({ survey }: { survey: PropellerSurvey }) {
  if (!survey.products) return <span className="text-xs text-surface-600">—</span>;
  if (survey.type === 'PREPROCESSED') return <span className="text-xs text-surface-600">pré-processado</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {KEY_PRODUCTS.map((product) => {
        const present = survey.products!.includes(product);
        return (
          <span
            key={product}
            title={`${PRODUCT_LABELS[product]}: ${present ? 'gerado' : 'não gerado'}`}
            className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${present ? 'bg-brand-100 text-brand-800' : 'bg-surface-100 text-surface-600 line-through'}`}
          >
            {SHORT[product]}
          </span>
        );
      })}
    </span>
  );
}

// Produtos de um levantamento, buscados no servidor ao expandir a linha.
function SurveyFiles({ siteId, surveyId }: { siteId: string; surveyId: string }) {
  const [files, setFiles] = useState<PropellerFile[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    fetchSurveyFiles(siteId, surveyId, controller.signal)
      .then(setFiles)
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : 'Falha ao consultar os arquivos.');
      });
    return () => controller.abort();
  }, [siteId, surveyId]);

  if (error) return <p className="text-sm text-rose-700">{error}</p>;
  if (!files) return <p className="text-sm text-surface-600">Consultando produtos na Propeller…</p>;
  if (!files.length) return <p className="text-sm text-surface-600">Nenhum produto disponível.</p>;

  const total = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  const groups = new Map<string, PropellerFile[]>();
  for (const file of files) groups.set(file.type, [...(groups.get(file.type) ?? []), file]);

  return (
    <div>
      <p className="text-xs text-surface-600">
        {number(files.length)} arquivo(s) · {formatBytes(total)}
      </p>
      <ul className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {[...groups].map(([type, items]) => (
          <li key={type} className="rounded-xl border border-brand-100 bg-white px-3 py-2">
            <p className="text-sm font-semibold text-surface-900">{FILE_TYPE_LABELS[type] ?? type}</p>
            <p className="text-xs text-surface-600">
              {[...new Set(items.map((f) => f.format?.toUpperCase()).filter(Boolean))].join(', ') || '—'} ·{' '}
              {formatBytes(items.reduce((sum, f) => sum + f.sizeBytes, 0))}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Painel de um site: indicadores, voos por mês e histórico com os produtos de cada levantamento. */
export function PropellerSiteDetail({
  site,
  referenceDate,
  onClose,
}: {
  site: PropellerSite;
  referenceDate: string;
  onClose: () => void;
}) {
  const [openSurvey, setOpenSurvey] = useState<string | null>(null);
  const [mapSurvey, setMapSurvey] = useState<string | null>(site.history[0]?.id ?? null);
  const mapSurveyInfo = site.history.find((survey) => survey.id === mapSurvey);

  const monthly = useMemo(() => {
    const now = new Date(referenceDate);
    const counts = new Map<string, number>();
    for (const survey of site.history)
      counts.set(survey.captured.slice(0, 7), (counts.get(survey.captured.slice(0, 7)) ?? 0) + 1);
    return Array.from({ length: 12 }, (_, i) => {
      const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + i, 1));
      const key = date.toISOString().slice(0, 7);
      const month = MONTHS[date.getUTCMonth()];
      return {
        key,
        label: `${month}/${String(date.getUTCFullYear()).slice(2)}`,
        full: `${month} de ${date.getUTCFullYear()}`,
        value: counts.get(key) ?? 0,
      };
    });
  }, [site.history, referenceDate]);

  const typeLabels = site.types.map((type) => SURVEY_TYPE_LABELS[type] ?? type).join(', ');

  return (
    <section
      aria-labelledby="propeller-site-title"
      className="mt-6 rounded-[24px] border-2 border-brand-200 bg-white p-5 shadow-panel md:p-6"
    >
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-brand-700">Site selecionado</p>
          <h3 id="propeller-site-title" className="mt-1 text-xl font-semibold text-surface-900">
            {site.name}
          </h3>
          <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-surface-700">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-brand-100 px-2.5 py-0.5">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 rounded-full"
                style={{ backgroundColor: STATUS_COLORS[site.status] }}
              />
              {STATUS_LABELS[site.status]}
            </span>
            {typeLabels ? <span>{typeLabels}</span> : null}
            <span>· {site.group}</span>
            {site.dateCreated ? <span>· criado em {formatDate(site.dateCreated)}</span> : null}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="self-start rounded-xl border border-brand-100 px-3 py-1.5 text-xs font-semibold text-surface-700 hover:bg-brand-50"
        >
          Fechar
        </button>
      </div>

      {site.history.length ? (
        <>
          {site.limits ? (
            <p className="mt-3 text-xs text-surface-600">
              Cadência habitual de {formatDays(site.cadenceDays)}: em dia até {site.limits.ok} dias sem voo, atenção até{' '}
              {site.limits.attention} dias, atrasado depois disso e inativo após 180 dias.
            </p>
          ) : site.status === 'single' ? (
            <p className="mt-3 text-xs text-surface-600">
              Site pontual: um único dia de voo ou uma campanha curta (menos de 30 dias entre o primeiro e o último
              voo), por isso não há alerta de atraso.
            </p>
          ) : null}
          <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
            <Fact
              label="Último voo"
              value={formatDate(site.lastCaptured)}
              hint={site.daysSinceLast != null ? `há ${number(site.daysSinceLast)} dias` : undefined}
            />
            <Fact label="Primeiro voo" value={formatDate(site.firstCaptured)} />
            <Fact
              label="Levantamentos"
              value={number(site.surveys)}
              hint={`${number(site.surveysLast30d)} nos últimos 30 dias`}
            />
            <Fact
              label="Intervalo entre voos"
              value={formatDays(site.cadenceDays)}
              hint="mediana entre voos em dias distintos"
            />
            <Fact label="Voo → envio" value={formatHours(site.medianSubmitHours)} hint="mediana do site" />
            <Fact
              label="Volume armazenado"
              value={formatBytes(site.totalBytes)}
              hint={
                site.quality.base
                  ? `GCP em ${formatPercent(site.quality.products.gcp, site.quality.base)} dos voos · MDT em ${formatPercent(site.quality.products.terrain_dtm, site.quality.base)}`
                  : undefined
              }
            />
          </div>

          {mapSurvey ? (
            <>
              <h4 className="mt-6 text-sm font-semibold text-surface-900">
                Mapa dos voos
                {mapSurveyInfo ? (
                  <span className="font-normal text-surface-600">
                    {' '}
                    · {formatDate(mapSurveyInfo.captured)} · {mapSurveyInfo.name}
                  </span>
                ) : null}
              </h4>
              <p className="mt-1 text-xs text-surface-600">
                Área efetivamente voada e pontos de controle do levantamento. Escolha outro voo no histórico abaixo.
              </p>
              <div className="mt-3">
                <Suspense fallback={<div className="h-[400px] rounded-2xl bg-surface-50" />}>
                  <SurveyMap site={site} surveyId={mapSurvey} onSelectSurvey={setMapSurvey} />
                </Suspense>
              </div>
            </>
          ) : null}

          <h4 className="mt-6 text-sm font-semibold text-surface-900">Voos por mês (últimos 12 meses)</h4>
          <KartadoTrendBars points={monthly} ariaLabel={`Voos por mês em ${site.name}`} column="Mês" series="Voos" />

          <h4 className="mt-6 text-sm font-semibold text-surface-900">Histórico de levantamentos</h4>
          <p className="mt-1 text-xs text-surface-600">
            Clique num levantamento para vê-lo no mapa e listar os produtos gerados.
          </p>
          <div className="mt-3 max-h-[520px] overflow-auto rounded-2xl border border-brand-100">
            <table className="w-full min-w-[920px] text-left text-sm">
              <caption className="sr-only">Histórico de levantamentos de {site.name}</caption>
              <thead className="sticky top-0 bg-brand-50 text-xs uppercase tracking-wide text-surface-700">
                <tr>
                  <th scope="col" className="p-3">
                    Voo
                  </th>
                  <th scope="col" className="p-3">
                    Levantamento
                  </th>
                  <th scope="col" className="p-3">
                    Tipo
                  </th>
                  <th scope="col" className="p-3">
                    Enviado à Propeller
                  </th>
                  <th scope="col" className="p-3 text-right">
                    Voo → envio
                  </th>
                  <th scope="col" className="p-3">
                    Produtos
                  </th>
                  <th scope="col" className="p-3 text-right">
                    Desde o voo anterior
                  </th>
                </tr>
              </thead>
              <tbody>
                {site.history.map((survey) => {
                  const open = openSurvey === survey.id;
                  return (
                    <Fragment key={survey.id}>
                      <tr
                        aria-current={survey.id === mapSurvey ? 'true' : undefined}
                        className={`border-t border-brand-50 ${open ? 'bg-brand-50' : survey.id === mapSurvey ? 'bg-lime-50' : 'hover:bg-brand-50/60'}`}
                      >
                        <td className="whitespace-nowrap p-3 tabular-nums">{formatDate(survey.captured)}</td>
                        <td className="p-3">
                          <button
                            type="button"
                            aria-expanded={open}
                            onClick={() => {
                              setOpenSurvey(open ? null : survey.id);
                              setMapSurvey(survey.id);
                            }}
                            className="text-left font-medium text-brand-700 hover:underline"
                          >
                            <span aria-hidden="true" className="mr-1 inline-block w-3">
                              {open ? '▾' : '▸'}
                            </span>
                            {survey.name}
                          </button>
                        </td>
                        <td className="p-3">{survey.type ? (SURVEY_TYPE_LABELS[survey.type] ?? survey.type) : '—'}</td>
                        <td className="whitespace-nowrap p-3 tabular-nums">{formatDate(survey.submitted)}</td>
                        <td className="p-3 text-right tabular-nums">{formatHours(survey.submitHours)}</td>
                        <td className="p-3">
                          <ProductBadges survey={survey} />
                        </td>
                        <td className="p-3 text-right tabular-nums">{formatDays(survey.daysSincePrevious)}</td>
                      </tr>
                      {open ? (
                        <tr className="bg-brand-50/40">
                          <td colSpan={7} className="px-4 pb-4 pt-2">
                            <SurveyFiles siteId={site.id} surveyId={survey.id} />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="mt-5 rounded-2xl bg-surface-50 px-4 py-3 text-sm text-surface-700">
          Este site está cadastrado na Propeller, mas ainda não tem nenhum levantamento.
        </p>
      )}
    </section>
  );
}
