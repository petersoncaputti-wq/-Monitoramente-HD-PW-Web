import { useEffect, useRef, useState } from 'react';
import type { AuditItem } from '@/services/kartadoAuditService';
import type { AuditBuckets } from '@/components/KartadoAuditCharts';
import type { AuditFilters } from '@/utils/kartadoAudit';

type Filters = AuditFilters & { origin: string; classFilter: string };
type Block = {
  items: Pick<
    AuditItem,
    'uuid' | 'numero' | 'origem' | 'natureza' | 'classe' | 'trecho' | 'rodovia' | 'status' | 'dataVencimento'
  >[];
  next: string | null;
};
type Kind = 'inventory' | 'reportings';
interface Summary {
  months: import('@/utils/kartadoTrends').TrendRow[];
  counts: {
    total: number;
    pending: number;
    completed: number;
    other: number;
    overdue: number;
    north: number;
    south: number;
  };
  buckets: AuditBuckets;
  options: Record<'origem' | 'natureza' | 'classe' | 'status' | 'rodovia', string[]>;
  total: number;
  updated: number;
}
const PAGE_SIZE = 20;
const PAGES_PER_BLOCK = 5;

// Cada conjunto de filtros mantém poucos blocos e só os cursores anteriores.
// O cursor é o último UUID exibível, nunca a linha adicional de controle.
function createReader(companyUuid: string, filters: Filters, signal: AbortSignal, force: boolean, kind: Kind) {
  const cursors = [''];
  const blocks = new Map<number, Block>();
  const pending = new Map<number, Promise<Block>>();
  async function request(cursor: string, refresh = false) {
    const response = await fetch('/api/v1/kartado/reportings/query', {
      method: 'POST',
      credentials: 'same-origin',
      signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ companyUuid, kind, filters, cursor, force: refresh }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(result?.items))
      throw new Error(result?.error || 'Não foi possível consultar os registros.');
    return result;
  }
  function save(index: number, block: Block) {
    if (block.next) cursors[index + 1] = block.next;
    blocks.set(index, block);
    if (blocks.size > 6) blocks.delete(blocks.keys().next().value!);
    return block;
  }
  async function first() {
    const result: Block & Summary = await request('', force);
    save(0, result);
    return result;
  }
  async function read(index: number): Promise<Block> {
    const hit = blocks.get(index);
    if (hit) return hit;
    const running = pending.get(index);
    if (running) return running;
    if (cursors[index] === undefined) throw new Error('A base mudou. Atualize os registros.');
    const task = request(cursors[index])
      .then((block) => save(index, block))
      .finally(() => pending.delete(index));
    pending.set(index, task);
    return task;
  }
  return { first, read };
}

export function usePagedReportings(company: string, filters: Filters, page: number, enabled: boolean, kind: Kind) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    summary?: Summary;
    reader?: ReturnType<typeof createReader>;
    error?: string;
  }>();
  const [display, setDisplay] = useState<{ key: string; page: number; rows: Block['items']; error?: string }>();
  const forceNext = useRef(false);
  const key = JSON.stringify([company, filters, revision, kind]);
  const current = result?.key === key ? result : undefined;
  const previousSearch = useRef('');
  const [options, setOptions] = useState<Summary['options']>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const [, values]: [string, Filters] = JSON.parse(key);
    const debounce = values.search !== previousSearch.current && values.search !== '';
    previousSearch.current = values.search;
    const timer = window.setTimeout(
      () => {
        const reader = createReader(company, values, signal, forceNext.current, kind);
        forceNext.current = false;
        reader
          .first()
          .then((summary) => {
            if (signal.aborted) return;
            setOptions(summary.options);
            setResult({ key, reader, summary });
          })
          .catch((reason) => {
            if (!signal.aborted) setResult({ key, error: reason.message });
          });
      },
      debounce ? 400 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [company, enabled, key, kind]);

  useEffect(() => {
    if (!current?.reader || !current.summary) return;
    const { reader, summary } = current;
    let active = true;
    const index = Math.floor((page - 1) / PAGES_PER_BLOCK);
    const offset = ((page - 1) % PAGES_PER_BLOCK) * PAGE_SIZE;
    reader
      .read(index)
      .then((block) => {
        if (!active) return;
        const expected = Math.min(PAGE_SIZE, summary.counts.total - (page - 1) * PAGE_SIZE);
        const rows = block.items.slice(offset, offset + PAGE_SIZE);
        if (rows.length !== expected) throw new Error('A base mudou. Atualize os registros.');
        setDisplay({ key, page, rows });
        if (block.next && offset >= 3 * PAGE_SIZE) void reader.read(index + 1).catch(() => {});
      })
      .catch((reason) => {
        if (active) setDisplay({ key, page, rows: [], error: reason.message });
      });
    return () => {
      active = false;
    };
  }, [current, page, key]);
  const block = display?.key === key && display.page === page ? display : undefined;
  return {
    summary: current?.summary,
    options,
    rows: block?.rows ?? [],
    busy: !current?.error && !block,
    error: current?.error || block?.error || '',
    refresh() {
      forceNext.current = true;
      setRevision((n) => n + 1);
    },
  };
}
