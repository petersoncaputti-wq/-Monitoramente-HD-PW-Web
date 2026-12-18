import { useEffect, useState, type ReactNode } from 'react';
import {
  loadKartadoContracts,
  loadKartadoRdo,
  type KartadoContractsData,
  type KartadoRdoData,
} from '@/services/kartadoService';

// RDO e Contratos da unidade: só existem no Databricks da Kartado.
const number = (value: number | null | undefined) =>
  value == null ? '—' : value.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
const money = (value: number | null | undefined) =>
  value == null ? '—' : value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const day = (value: string | null) =>
  value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10).split('-').reverse().join('/') : value || '—';
const monthName = (value: string) => {
  const [year, month] = value.split('-').map(Number);
  return new Date(year, month - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
};
const button = 'rounded-xl border border-brand-200 px-4 py-2 text-sm font-semibold text-brand-700 disabled:opacity-50';

function Card({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="min-w-0 rounded-2xl border border-brand-100 bg-white p-5">
      <h4 className="font-semibold text-surface-900">{title}</h4>
      <p className="mt-1 text-xs text-surface-600">{description}</p>
      <div className="mt-4">{children}</div>
    </section>
  );
}
function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="text-xs text-surface-600">
      {label}
      <strong className="mt-0.5 block text-lg font-semibold tabular-nums text-surface-900">{value}</strong>
    </div>
  );
}
function Bars({ title, data }: { title: string; data: Array<{ name: string; count: number }> }) {
  const max = Math.max(...data.map((item) => item.count), 1);
  return (
    <div className="min-w-0">
      <p className="mb-2 text-xs font-semibold text-surface-700">{title}</p>
      {data.length ? (
        <ul className="space-y-1.5">
          {data.slice(0, 8).map((item) => (
            <li key={item.name} className="text-xs">
              <div className="flex justify-between gap-3">
                <span className="truncate text-surface-700" title={item.name}>
                  {item.name}
                </span>
                <span className="tabular-nums text-surface-900">{number(item.count)}</span>
              </div>
              <div className="mt-0.5 h-1.5 rounded-full bg-surface-100">
                <div className="h-full rounded-full bg-brand-600" style={{ width: `${(item.count / max) * 100}%` }} />
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-surface-500">Sem registros.</p>
      )}
    </div>
  );
}
function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ data: T | null; error: string; loading: boolean }>({
    data: null,
    error: '',
    loading: true,
  });
  useEffect(() => {
    let active = true;
    setState((current) => ({ ...current, loading: true, error: '' }));
    load()
      .then((data) => active && setState({ data, error: '', loading: false }))
      .catch(
        (error: unknown) =>
          active &&
          setState({ data: null, error: error instanceof Error ? error.message : 'Indisponível.', loading: false }),
      );
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}
function Status({ loading, error, what }: { loading: boolean; error: string; what: string }) {
  if (error)
    return (
      <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">
        {error}
      </p>
    );
  if (loading)
    return (
      <p role="status" className="rounded-xl bg-brand-50 p-3 text-sm text-surface-700">
        Consultando {what} no Databricks…
      </p>
    );
  return null;
}

export function KartadoUnitRdo({ company }: { company: string }) {
  const [month, setMonth] = useState('');
  const [showAll, setShowAll] = useState(false);
  const { data, error, loading } = useLoad<KartadoRdoData>(() => loadKartadoRdo(company, month), [company, month]);
  const rows = data ? (showAll ? data.rdos : data.rdos.slice(0, 15)) : [];
  return (
    <Card
      title="RDO — Relatório Diário de Obra"
      description="RDOs do mês com mão de obra, veículos, equipamentos, ocorrências e apontamentos vinculados."
    >
      {data && data.meses.length > 0 && (
        <label className="mb-4 flex items-center gap-2 text-xs text-surface-700">
          Mês
          <select
            className="rounded-lg border border-brand-100 px-2 py-1 text-sm"
            value={month || data.mes}
            onChange={(event) => {
              setShowAll(false);
              setMonth(event.target.value);
            }}
          >
            {[...new Set([data.mes, ...data.meses.map((m) => m.mes)])]
              .sort()
              .reverse()
              .map((value) => (
                <option key={value} value={value}>
                  {monthName(value)} ({data.meses.find((m) => m.mes === value)?.total ?? 0})
                </option>
              ))}
          </select>
        </label>
      )}
      <Status loading={loading} error={error} what="os RDOs" />
      {data && !loading && (
        <>
          {data.resumo.rdos === 0 ? (
            <p className="text-sm text-surface-600">Nenhum RDO em {monthName(data.mes)}.</p>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <Kpi label="RDOs" value={number(data.resumo.rdos)} />
                <Kpi label="Dias com RDO" value={number(data.resumo.dias)} />
                <Kpi label="Dias sem trabalho" value={number(data.resumo.diasSemTrabalho)} />
                <Kpi label="Apontamentos vinculados" value={number(data.resumo.apontamentos)} />
                <Kpi label="Mão de obra (soma)" value={number(data.resumo.trabalhadores)} />
                <Kpi label="Veículos (soma)" value={number(data.resumo.veiculos)} />
                <Kpi label="Equipamentos (soma)" value={number(data.resumo.equipamentos)} />
                <Kpi label="Ocorrências" value={number(data.resumo.ocorrencias)} />
              </div>
              <div className="mt-5 grid gap-5 md:grid-cols-3">
                <Bars title="Por equipe" data={data.porEquipe} />
                <Bars title="Mão de obra por função" data={data.maoDeObra} />
                <Bars title="Etapa de aprovação" data={data.porAprovacao} />
              </div>
              <div className="mt-5 overflow-x-auto">
                <table className="w-full min-w-[760px] text-left text-xs">
                  <thead className="text-surface-600">
                    <tr>
                      {[
                        'Data',
                        'RDO',
                        'Equipe',
                        'Responsável',
                        'Aprovação',
                        'Mão de obra',
                        'Veíc.',
                        'Equip.',
                        'Ocorr.',
                        'Apont.',
                      ].map((head) => (
                        <th key={head} className="border-b border-brand-100 p-2 font-semibold">
                          {head}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((rdo) => (
                      <tr key={rdo.uuid} className="border-b border-surface-100">
                        <td className="p-2 tabular-nums">{day(rdo.data)}</td>
                        <td className="p-2">
                          {rdo.link ? (
                            <a
                              href={rdo.link}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-brand-700 underline"
                            >
                              {rdo.numero || 'RDO'}
                            </a>
                          ) : (
                            rdo.numero || 'RDO'
                          )}
                          {rdo.semTrabalho && <span className="ml-1 text-amber-700">(sem trabalho)</span>}
                        </td>
                        <td className="p-2">{rdo.equipe || '—'}</td>
                        <td className="p-2">{rdo.responsavel || '—'}</td>
                        <td className="p-2">{rdo.aprovacao || '—'}</td>
                        <td className="p-2 tabular-nums">{number(rdo.trabalhadores)}</td>
                        <td className="p-2 tabular-nums">{number(rdo.veiculos)}</td>
                        <td className="p-2 tabular-nums">{number(rdo.equipamentos)}</td>
                        <td className="p-2 tabular-nums">{number(rdo.ocorrencias)}</td>
                        <td className="p-2 tabular-nums">{number(rdo.apontamentos)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {data.rdos.length > 15 && (
                <button type="button" className={`${button} mt-3`} onClick={() => setShowAll((value) => !value)}>
                  {showAll ? 'Mostrar menos' : `Mostrar todos os ${data.rdos.length} RDOs`}
                </button>
              )}
              {data.ocorrencias.some((o) => o.descricao && o.descricao !== 'N/A') && (
                <div className="mt-5">
                  <p className="mb-2 text-xs font-semibold text-surface-700">Ocorrências registradas</p>
                  <ul className="space-y-1 text-xs text-surface-700">
                    {data.ocorrencias
                      .filter((o) => o.descricao && o.descricao !== 'N/A')
                      .slice(0, 10)
                      .map((o, index) => (
                        <li key={`${o.rdo}-${index}`}>
                          <span className="tabular-nums text-surface-500">{day(o.data)}</span> · {o.rdo} ·{' '}
                          <strong>{o.descricao}</strong>
                          {o.detalhe ? ` — ${o.detalhe}` : ''}
                          {o.duracao ? ` (impacto ${o.duracao})` : ''}
                          {o.origem ? ` · ${o.origem}` : ''}
                        </li>
                      ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </>
      )}
    </Card>
  );
}

export function KartadoUnitContracts({ company }: { company: string }) {
  const { data, error, loading } = useLoad<KartadoContractsData>(() => loadKartadoContracts(company), [company]);
  return (
    <Card
      title="Contratos"
      description="Contratos da unidade, valor gasto, itens com saldo baixo, utilizações e avaliações de campo."
    >
      <Status loading={loading} error={error} what="os contratos" />
      {data && !loading && (
        <>
          {data.contratos.length === 0 ? (
            <p className="text-sm text-surface-600">Nenhum contrato cadastrado na Kartado para esta unidade.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-left text-xs">
                <thead className="text-surface-600">
                  <tr>
                    {['Contrato', 'Tipo', 'Empresa', 'Status', 'Vigência', 'Valor total', 'Gasto', '% gasto'].map(
                      (head) => (
                        <th key={head} className="border-b border-brand-100 p-2 font-semibold">
                          {head}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {data.contratos.map((contract) => (
                    <tr key={contract.uuid} className="border-b border-surface-100 align-top">
                      <td className="p-2">
                        {contract.link ? (
                          <a
                            href={contract.link}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-brand-700 underline"
                          >
                            {contract.nome || 'Contrato'}
                          </a>
                        ) : (
                          contract.nome || 'Contrato'
                        )}
                        {contract.numeroObjeto && (
                          <span className="block text-surface-500">Objeto {contract.numeroObjeto}</span>
                        )}
                      </td>
                      <td className="p-2">{[...new Set(contract.tipos.map((t) => t.tipo))].join(', ') || '—'}</td>
                      <td className="p-2">{contract.empresa || '—'}</td>
                      <td className="p-2">{contract.status || '—'}</td>
                      <td className="p-2 tabular-nums">
                        {day(contract.inicio)} a {day(contract.fim)}
                      </td>
                      <td className="p-2 tabular-nums">{money(contract.valorTotal)}</td>
                      <td className="p-2 tabular-nums">{money(contract.valorGasto)}</td>
                      <td className="p-2">
                        <span className="tabular-nums">
                          {contract.pctGasto == null ? '—' : `${number(contract.pctGasto)}%`}
                        </span>
                        {contract.pctGasto != null && (
                          <div className="mt-1 h-1.5 w-20 rounded-full bg-surface-100">
                            <div
                              className={`h-full rounded-full ${contract.pctGasto >= 90 ? 'bg-red-600' : 'bg-brand-600'}`}
                              style={{ width: `${Math.min(contract.pctGasto, 100)}%` }}
                            />
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="mt-5 grid gap-5 md:grid-cols-2">
            <div className="min-w-0">
              <p className="mb-2 text-xs font-semibold text-surface-700">Itens com menos de 10% de saldo</p>
              {data.itensSaldoBaixo.length ? (
                <ul className="space-y-1 text-xs text-surface-700">
                  {data.itensSaldoBaixo.slice(0, 10).map((item, index) => (
                    <li key={`${item.codigo}-${index}`}>
                      {item.codigo && <span className="text-surface-500">{item.codigo} · </span>}
                      <strong>{item.nome}</strong> — resta {number(item.restante)} de {number(item.quantidade)}{' '}
                      {item.unidade || ''}
                      {item.contrato ? <span className="text-surface-500"> · {item.contrato}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-surface-500">Nenhum item com saldo baixo.</p>
              )}
            </div>
            <div className="min-w-0">
              <p className="mb-2 text-xs font-semibold text-surface-700">Utilizações (quantidades executadas)</p>
              {data.utilizacoes.length ? (
                <ul className="space-y-1 text-xs text-surface-700">
                  {data.utilizacoes.map((u) => (
                    <li key={`${u.status}-${u.tipo}`} className="flex justify-between gap-3">
                      <span>
                        {u.status} · {u.tipo || 'tipo não informado'}
                      </span>
                      <span className="tabular-nums">
                        {number(u.registros)} · {money(u.valor)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-surface-500">Sem utilizações registradas.</p>
              )}
            </div>
          </div>
          {data.avaliacoes.length > 0 && (
            <div className="mt-5">
              <p className="mb-2 text-xs font-semibold text-surface-700">
                Avaliações de campo (contratos por performance)
              </p>
              <ul className="space-y-1 text-xs text-surface-700">
                {data.avaliacoes.slice(0, 10).map((a, index) => (
                  <li key={`${a.numero}-${index}`}>
                    <span className="tabular-nums text-surface-500">{day(a.data)}</span> · {a.numero} · {a.nome} —{' '}
                    <strong>nota {number(a.nota)}</strong> · {a.status || 'status não informado'}
                    {a.boletim ? ` · ${a.boletim}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
