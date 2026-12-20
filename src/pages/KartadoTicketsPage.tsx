import { useMemo, useEffect, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { Link, useSearchParams } from 'react-router-dom';
import { KartadoTicketsIndicators } from '@/components/KartadoTicketsIndicators';
import { useAuth } from '@/contexts/AuthContext';
import { loadKartadoCompanies, type KartadoCompany } from '@/services/kartadoService';

type Ticket = {
  id: string;
  case_number: string;
  kartado_case_number: string;
  unit_id: string;
  unit_name: string;
  subject: string;
  description: string;
  status: string;
  requester: string;
  responsible: string;
  responsible_id: string | null;
  resolution: string;
  opened_at: string;
  closed_at: string | null;
  updated_at: string;
};
type Responsible = { id: string; name: string; email: string };
const statuses = ['Novo', 'Em atendimento', 'Aguardando', 'Encerrado'];
const inputClass = 'w-full rounded-xl border border-brand-100 bg-white px-3 py-2.5 text-sm text-surface-900';
const buttonClass =
  'rounded-xl border border-brand-200 px-4 py-2 text-sm font-semibold text-brand-700 disabled:opacity-50';
const dateLabel = (value: string) => new Date(value).toLocaleString('pt-BR');
function localDate(value: string) {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function emptyTicket(): Ticket {
  return {
    id: '',
    case_number: '',
    kartado_case_number: '',
    unit_id: '',
    unit_name: '',
    subject: '',
    description: '',
    status: 'Novo',
    requester: '',
    responsible: '',
    responsible_id: null,
    resolution: '',
    opened_at: localDate(new Date().toISOString()),
    closed_at: null,
    updated_at: '',
  };
}

export function KartadoTicketsPage({ unit }: { unit?: KartadoCompany }) {
  const { profile } = useAuth();
  const canManage = profile?.role === 'admin' && !unit;
  const [rows, setRows] = useState<Ticket[]>([]);
  const [companies, setCompanies] = useState<KartadoCompany[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Ticket>(emptyTicket);
  const formRef = useRef<HTMLFormElement>(null);
  const [detail, setDetail] = useState<Ticket | null>(null);
  const [search, setSearch] = useState('');
  const [unitId, setUnitId] = useState('');
  const [status, setStatus] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [indicator, setIndicator] = useState('');
  const [responsibles, setResponsibles] = useState<Responsible[]>([]);
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedTicketId = searchParams.get('chamado');
  const unitKey = unit?.uuid || unit?.id || '';
  // Booleano estável: o objeto `unit` pode ser recriado a cada renderização do pai.
  const hasUnit = Boolean(unit);
  async function request<T>(path: string, options?: RequestInit): Promise<T> {
    const response = await fetch(`/api/kartado-tickets${path}`, {
      credentials: 'same-origin',
      ...options,
      headers: { 'Content-Type': 'application/json', ...options?.headers },
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Não foi possível consultar os chamados.');
    return data;
  }
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    request<Ticket[]>(unitKey ? `?unit=${encodeURIComponent(unitKey)}` : '')
      .then((data) => {
        if (active) setRows(data);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    if (!hasUnit)
      loadKartadoCompanies()
        .then((data) => {
          if (active) setCompanies(data);
        })
        .catch(() => {
          if (active) setMessage('Não foi possível carregar as unidades. Atualize a página para tentar novamente.');
        });
    return () => {
      active = false;
    };
  }, [unitKey, hasUnit]);
  useEffect(() => {
    if (!canManage) return;
    let active = true;
    request<Responsible[]>('/responsibles')
      .then((data) => {
        if (active) setResponsibles(data);
      })
      .catch(() => {
        if (active) setMessage('Não foi possível carregar a lista de responsáveis.');
      });
    return () => {
      active = false;
    };
  }, [canManage]);
  // Link do e-mail de notificação: /kartado/chamados?chamado=<id> abre os detalhes do chamado.
  useEffect(() => {
    if (!linkedTicketId || loading) return;
    const linked = rows.find((row) => row.id === linkedTicketId);
    if (linked) setDetail(linked);
    else setMessage('O chamado do link não foi encontrado.');
    setSearchParams(
      (current) => {
        current.delete('chamado');
        return current;
      },
      { replace: true },
    );
  }, [linkedTicketId, loading, rows, setSearchParams]);
  useEffect(() => setPage(1), [search, unitId, status, from, to, indicator]);
  const scoped = useMemo(() => {
    const term = search.toLocaleLowerCase('pt-BR');
    const start = from ? new Date(`${from}T00:00:00`) : null;
    const end = to ? new Date(`${to}T23:59:59.999`) : null;
    return rows.filter(
      (row) =>
        (!unitId || row.unit_id === unitId) &&
        (!status || row.status === status) &&
        (!start || new Date(row.opened_at) >= start) &&
        (!end || new Date(row.opened_at) <= end) &&
        (!search ||
          [
            row.case_number,
            row.kartado_case_number || '',
            row.subject,
            row.requester,
            row.responsible,
            row.description,
            row.unit_name,
          ].some((value) => value.toLocaleLowerCase('pt-BR').includes(term))),
    );
  }, [rows, unitId, status, from, to, search]);
  const filtered = useMemo(
    () =>
      !indicator
        ? scoped
        : scoped.filter(
            (row) =>
              !indicator ||
              (indicator === 'closed'
                ? row.status === 'Encerrado'
                : indicator === 'pending'
                  ? row.status !== 'Encerrado'
                  : indicator === 'escalated'
                    ? Boolean(row.kartado_case_number?.trim())
                    : Boolean(row.kartado_case_number?.trim()) && row.status !== 'Encerrado'),
          ),
    [scoped, indicator],
  );
  const totalPages = Math.max(1, Math.ceil(filtered.length / 20)),
    visiblePage = Math.min(page, totalPages);
  const unitOptions = useMemo(() => {
    const options = new Map(rows.map((row) => [row.unit_id, row.unit_name]));
    companies.forEach((company) => options.set(company.uuid || company.id || '', company.name));
    return options;
  }, [rows, companies]);
  const change = (key: keyof Ticket, value: string) =>
    setDraft((current) => ({
      ...current,
      [key]: value,
      ...(key === 'status'
        ? { closed_at: value === 'Encerrado' ? current.closed_at || localDate(new Date().toISOString()) : null }
        : {}),
    }));
  function resetDraft() {
    setDraft(emptyTicket());
    setError('');
    setMessage('');
  }
  function exportTickets() {
    if (loading || !filtered.length) return;
    const sheet = XLSX.utils.json_to_sheet(
      filtered.map((row) => ({
        'Número do chamado': row.case_number,
        'Chamado Kartado': row.kartado_case_number || '',
        Unidade: row.unit_name,
        Assunto: row.subject,
        Descrição: row.description,
        Status: row.status,
        Solicitante: row.requester,
        Responsável: row.responsible,
        Abertura: new Date(row.opened_at),
        Fechamento: row.closed_at ? new Date(row.closed_at) : '',
        Atualização: new Date(row.updated_at),
        'Solução / observações': row.resolution,
      })),
      { dateNF: 'dd/mm/yyyy hh:mm' },
    );
    sheet['!cols'] = [22, 22, 30, 45, 60, 20, 28, 28, 22, 22, 22, 60].map((wch) => ({ wch }));
    sheet['!autofilter'] = { ref: sheet['!ref']! };
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Chamados Kartado');
    const scope = search || unitId || status || from || to || unitKey || indicator ? 'filtrados' : 'todos';
    const today = localDate(new Date().toISOString()).slice(0, 10);
    XLSX.writeFile(workbook, `kartado-chamados-${scope}-${today}.xlsx`);
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!canManage || busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const saved = await request<Ticket>(draft.id ? `/${draft.id}` : '', {
        method: draft.id ? 'PATCH' : 'POST',
        body: JSON.stringify({
          ...draft,
          opened_at: new Date(draft.opened_at).toISOString(),
          closed_at: draft.status === 'Encerrado' && draft.closed_at ? new Date(draft.closed_at).toISOString() : null,
          unit_name: unitOptions.get(draft.unit_id) || draft.unit_name,
        }),
      });
      setRows((current) =>
        [saved, ...current.filter((row) => row.id !== saved.id)].sort((a, b) => b.opened_at.localeCompare(a.opened_at)),
      );
      setDraft(emptyTicket());
      setDetail(null);
      setMessage('Chamado salvo com sucesso.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Não foi possível salvar.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="mt-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-surface-900">Chamados {unit ? `· ${unit.name}` : 'Kartado'}</h2>
          <p className="mt-1 text-sm text-surface-600">
            {unit ? 'Acompanhe os chamados desta unidade.' : 'Registre e acompanhe as demandas de suporte por unidade.'}
          </p>
        </div>
        {unit && (
          <Link className={buttonClass} to="/kartado/chamados">
            Cadastro central de chamados
          </Link>
        )}
      </div>
      {error && (
        <p role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="rounded-xl bg-brand-50 p-4 text-sm text-brand-700">
          {message}
        </p>
      )}
      {canManage && (
        <form
          ref={formRef}
          onSubmit={save}
          className="scroll-mt-24 space-y-4 rounded-[24px] border border-brand-100 bg-white p-5 shadow-soft"
        >
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-[0.2em] text-brand-700">
              {draft.id ? 'Editar chamado' : 'Registro de chamados'}
            </h3>
            <p className="text-sm text-surface-700">
              Cadastre e mantenha os chamados que alimentam os indicadores da aba.
            </p>
          </div>
          <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-6">
            <label className="text-sm sm:col-span-6 lg:col-span-2">
              Unidade
              <select
                required
                className={inputClass}
                value={draft.unit_id}
                onChange={(e) => change('unit_id', e.target.value)}
              >
                <option value="">Selecione a unidade</option>
                {[...unitOptions].map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm sm:col-span-6 lg:col-span-2">
              Número do chamado
              <input
                required
                maxLength={100}
                className={inputClass}
                value={draft.case_number}
                onChange={(e) => change('case_number', e.target.value)}
              />
            </label>
            <label className="text-sm sm:col-span-6 lg:col-span-2">
              Chamado Kartado
              <input
                maxLength={100}
                className={inputClass}
                value={draft.kartado_case_number || ''}
                onChange={(e) => change('kartado_case_number', e.target.value)}
              />
            </label>
            <label className="text-sm sm:col-span-6">
              Assunto
              <input
                required
                maxLength={300}
                className={inputClass}
                value={draft.subject}
                onChange={(e) => change('subject', e.target.value)}
              />
            </label>
            <label className="text-sm sm:col-span-3">
              Solicitante
              <input
                maxLength={200}
                className={inputClass}
                value={draft.requester}
                onChange={(e) => change('requester', e.target.value)}
              />
            </label>
            <label className="text-sm sm:col-span-3">
              Responsável
              <select
                className={inputClass}
                value={draft.responsible_id || ''}
                onChange={(e) => {
                  const id = e.target.value || null;
                  setDraft((current) => ({
                    ...current,
                    responsible_id: id,
                    responsible: id ? responsibles.find((r) => r.id === id)?.name || '' : '',
                  }));
                }}
              >
                <option value="">
                  {!draft.responsible_id && draft.responsible
                    ? `${draft.responsible} (sem vínculo, não recebe e-mail)`
                    : 'Sem responsável'}
                </option>
                {draft.responsible_id && !responsibles.some((r) => r.id === draft.responsible_id) && (
                  <option value={draft.responsible_id}>{draft.responsible}</option>
                )}
                {responsibles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-xs text-surface-500">
                O responsável e quem criou o chamado são avisados por e-mail das alterações.
              </span>
            </label>
            <label className="text-sm sm:col-span-6">
              Descrição
              <textarea
                rows={3}
                maxLength={10000}
                className={inputClass}
                value={draft.description}
                onChange={(e) => change('description', e.target.value)}
              />
            </label>
            <label className="text-sm sm:col-span-6 lg:col-span-2">
              Status
              <select className={inputClass} value={draft.status} onChange={(e) => change('status', e.target.value)}>
                {statuses.map((value) => (
                  <option key={value}>{value}</option>
                ))}
              </select>
            </label>
            <label className="text-sm sm:col-span-6 lg:col-span-2">
              Abertura
              <input
                required
                type="datetime-local"
                className={inputClass}
                value={draft.opened_at}
                onChange={(e) => change('opened_at', e.target.value)}
              />
            </label>
            <label className="text-sm sm:col-span-6 lg:col-span-2">
              Fechamento (data e hora)
              <input
                required={draft.status === 'Encerrado'}
                disabled={draft.status !== 'Encerrado'}
                type="datetime-local"
                min={draft.opened_at}
                max={localDate(new Date().toISOString())}
                className={`${inputClass} disabled:bg-surface-50 disabled:text-surface-500`}
                value={draft.closed_at || ''}
                onChange={(e) => change('closed_at', e.target.value)}
              />
              {draft.status !== 'Encerrado' && (
                <span className="mt-1 block text-xs text-surface-600">
                  Selecione o status Encerrado para informar o fechamento.
                </span>
              )}
            </label>
            <label className="text-sm sm:col-span-6">
              Solução / observações
              <textarea
                rows={3}
                maxLength={10000}
                className={inputClass}
                value={draft.resolution}
                onChange={(e) => change('resolution', e.target.value)}
              />
            </label>
          </fieldset>
          <p className="text-xs text-surface-600">
            Ao selecionar Encerrado, confira a data e hora de finalização e ajuste para o fechamento real. Reabrir
            remove o fechamento.
          </p>
          <div className="flex gap-2">
            <button
              disabled={busy}
              className="rounded-2xl bg-brand-700 px-4 py-3 text-sm font-semibold text-white shadow-soft transition hover:bg-brand-800 disabled:opacity-60"
            >
              {busy ? 'Salvando...' : draft.id ? 'Atualizar chamado' : 'Registrar chamado'}
            </button>
            <button type="button" disabled={busy} className={buttonClass} onClick={resetDraft}>
              Limpar
            </button>
          </div>
        </form>
      )}
      <div className="rounded-2xl border border-brand-100 bg-white p-5">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="text-sm">
            Busca
            <input
              className={inputClass}
              placeholder="Número, Chamado Kartado, assunto ou pessoa"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          {!unit && (
            <label className="text-sm">
              Unidade
              <select className={inputClass} value={unitId} onChange={(e) => setUnitId(e.target.value)}>
                <option value="">Todas</option>
                {[...unitOptions].map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="text-sm">
            Status
            <select className={inputClass} value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">Todos</option>
              {statuses.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            Abertos de
            <input
              type="date"
              max={to || undefined}
              className={inputClass}
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label className="text-sm">
            Até
            <input
              type="date"
              min={from || undefined}
              className={inputClass}
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
        </div>
        <button
          className={`${buttonClass} mt-3`}
          onClick={() => {
            setSearch('');
            setUnitId('');
            setStatus('');
            setFrom('');
            setTo('');
            setIndicator('');
          }}
        >
          Limpar filtros
        </button>
      </div>
      {!loading && !error && <KartadoTicketsIndicators rows={scoped} selected={indicator} onSelect={setIndicator} />}

      {detail && (
        <article className="space-y-3 rounded-2xl border border-brand-100 bg-white p-5">
          <div className="flex justify-between gap-3">
            <h3 className="font-semibold">
              {detail.case_number} · {detail.subject}
            </h3>
            <button className={buttonClass} onClick={() => setDetail(null)}>
              Fechar detalhes
            </button>
          </div>
          <p className="text-sm">Chamado Kartado: {detail.kartado_case_number || '—'}</p>
          <p className="text-sm">
            {detail.unit_name} · {detail.status}
          </p>
          <p className="text-sm">
            Solicitante: {detail.requester || '—'} · Responsável: {detail.responsible || '—'}
          </p>
          <p className="text-sm">
            Abertura: {dateLabel(detail.opened_at)} · Atualização: {dateLabel(detail.updated_at)}
            {detail.closed_at ? ` · Fechamento: ${dateLabel(detail.closed_at)}` : ''}
          </p>
          <h4 className="text-sm font-semibold">Descrição</h4>
          <p className="whitespace-pre-wrap text-sm">{detail.description || 'Sem descrição.'}</p>
          <h4 className="text-sm font-semibold">Solução / observações</h4>
          <p className="whitespace-pre-wrap text-sm">{detail.resolution || 'Sem solução registrada.'}</p>
        </article>
      )}
      <div className="rounded-2xl border border-brand-100 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-semibold">Lista de chamados</h3>
          <button type="button" className={buttonClass} disabled={loading || !filtered.length} onClick={exportTickets}>
            Exportar Excel ({filtered.length})
          </button>
        </div>
        <p className="mt-2 text-xs text-surface-600">
          A exportação inclui todos os resultados da busca e dos filtros, em todas as páginas.
        </p>
        {indicator && (
          <p className="mt-2 text-sm font-medium text-brand-700">
            Lista filtrada pelo indicador:{' '}
            {
              (
                {
                  closed: 'Finalizados do recorte',
                  pending: 'Pendentes',
                  escalated: 'Escalados ao fornecedor',
                  escalatedPending: 'Escalados pendentes',
                } as Record<string, string>
              )[indicator]
            }
            .{' '}
            <button type="button" className="underline" onClick={() => setIndicator('')}>
              Mostrar todos do recorte
            </button>
          </p>
        )}
        {loading ? (
          <p role="status" className="py-6 text-sm">
            Carregando chamados…
          </p>
        ) : error && !rows.length ? (
          <p className="py-6 text-sm">A consulta não foi concluída. Atualize a página para tentar novamente.</p>
        ) : !filtered.length ? (
          <p className="py-6 text-sm text-surface-600">
            {rows.length ? 'Nenhum chamado corresponde aos filtros.' : 'Nenhum chamado cadastrado para esta consulta.'}
          </p>
        ) : (
          <>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr>
                    {[
                      'Número / assunto',
                      'Chamado Kartado',
                      'Unidade',
                      'Status',
                      'Responsável',
                      'Abertura',
                      'Fechamento (data e hora)',
                      'Ações',
                    ].map((label) => (
                      <th key={label} className="p-3">
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.slice((visiblePage - 1) * 20, visiblePage * 20).map((row) => (
                    <tr key={row.id} className="border-t border-brand-100">
                      <td className="p-3">
                        <strong>{row.case_number}</strong>
                        <p>{row.subject}</p>
                      </td>
                      <td className="p-3">{row.kartado_case_number || '—'}</td>
                      <td className="p-3">{row.unit_name}</td>
                      <td className="p-3">{row.status}</td>
                      <td className="p-3">{row.responsible || '—'}</td>
                      <td className="p-3">{dateLabel(row.opened_at)}</td>
                      <td className="p-3">{row.closed_at ? dateLabel(row.closed_at) : '—'}</td>
                      <td className="p-3">
                        <button className={buttonClass} onClick={() => setDetail(row)}>
                          Detalhes
                        </button>
                        {canManage && (
                          <button
                            className={`${buttonClass} mt-2`}
                            onClick={() => {
                              setDraft({
                                ...row,
                                opened_at: localDate(row.opened_at),
                                closed_at: row.closed_at ? localDate(row.closed_at) : null,
                              });
                              setDetail(null);
                              setError('');
                              setMessage('');
                              formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                            }}
                          >
                            Editar
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-3 text-sm">
              <span>
                {filtered.length} chamados · Página {visiblePage} de {totalPages}
              </span>
              <button className={buttonClass} disabled={visiblePage <= 1} onClick={() => setPage(visiblePage - 1)}>
                Anterior
              </button>
              <button
                className={buttonClass}
                disabled={visiblePage >= totalPages}
                onClick={() => setPage(visiblePage + 1)}
              >
                Próxima
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
