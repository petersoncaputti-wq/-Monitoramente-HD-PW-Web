import { Link } from 'react-router-dom';
import type { SystemKey } from '@/types/auth';

export function EngineeringSystemsHomePage({ systems }: { systems: SystemKey[] }) {
  const can = (system: SystemKey) => systems.includes(system);

  return (
    <section className="mt-6">
      <div className="rounded-[28px] border border-brand-100 bg-white px-6 py-7 shadow-soft md:px-8">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-brand-700">Sistemas de Engenharia</p>
        <h2 className="mt-3 text-2xl font-semibold text-surface-900 md:text-3xl">Selecione um sistema</h2>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-surface-700 md:text-base">
          Acesse os indicadores operacionais e gerenciais de cada plataforma.
        </p>

        {systems.length === 0 ? (
          <p className="mt-7 rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4 text-sm text-amber-800">
            Seu usuário ainda não tem painéis liberados. Peça a um administrador para liberar o acesso.
          </p>
        ) : null}

        <div className="mt-7 grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
          {can('totvs') ? (
            <Link
              to="/totvs/chamados"
              className="group flex min-h-56 flex-col rounded-[26px] border border-brand-100 bg-brand-50/50 p-6 transition hover:-translate-y-1 hover:border-brand-300 hover:bg-white hover:shadow-panel focus:outline-none focus:ring-2 focus:ring-brand-300"
            >
              <div className="grid h-14 w-14 place-items-center rounded-2xl bg-brand-700 text-lg font-bold text-white shadow-soft">
                MGI
              </div>
              <h3 className="mt-6 text-xl font-semibold text-surface-900">MGI</h3>
              <p className="mt-2 text-sm leading-6 text-surface-700">
                Indicadores dos chamados MGI com base no relatório completo em Excel.
              </p>
              <span className="mt-auto pt-5 text-sm font-semibold text-brand-700">Acessar indicadores →</span>
            </Link>
          ) : null}
          {can('projectwise') ? (
            <Link
              to="/projectwise/armazenamento"
              className="group flex min-h-56 flex-col rounded-[26px] border border-brand-100 bg-brand-50/50 p-6 transition hover:-translate-y-1 hover:border-brand-300 hover:bg-white hover:shadow-panel focus:outline-none focus:ring-2 focus:ring-brand-300"
            >
              <div className="grid h-14 w-14 place-items-center rounded-2xl bg-brand-700 text-lg font-bold text-white shadow-soft">
                PW
              </div>
              <h3 className="mt-6 text-xl font-semibold text-surface-900">ProjectWise</h3>
              <p className="mt-2 text-sm leading-6 text-surface-700">
                Armazenamento, usuários, chamados e indicadores operacionais do ProjectWise.
              </p>
              <span className="mt-auto pt-5 text-sm font-semibold text-brand-700 transition group-hover:text-brand-900">
                Acessar indicadores →
              </span>
            </Link>
          ) : null}

          {can('kartado') ? (
            <Link
              to="/kartado/auditoria"
              className="group flex min-h-56 flex-col rounded-[26px] border border-brand-100 bg-brand-50/50 p-6 transition hover:-translate-y-1 hover:border-brand-300 hover:bg-white hover:shadow-panel focus:outline-none focus:ring-2 focus:ring-brand-300"
            >
              <div className="grid h-14 w-14 place-items-center rounded-2xl bg-brand-700 text-lg font-bold text-white shadow-soft">
                KA
              </div>
              <h3 className="mt-6 text-xl font-semibold text-surface-900">Kartado</h3>
              <p className="mt-2 text-sm leading-6 text-surface-700">
                Auditoria de usuários, concessões, apontamentos, saúde e integrações do Kartado.
              </p>
              <span className="mt-auto pt-5 text-sm font-semibold text-brand-700 transition group-hover:text-brand-900">
                Acessar painel →
              </span>
            </Link>
          ) : null}

          {can('propeller') ? (
            <Link
              to="/propeller/levantamentos"
              className="group flex min-h-56 flex-col rounded-[26px] border border-brand-100 bg-brand-50/50 p-6 transition hover:-translate-y-1 hover:border-brand-300 hover:bg-white hover:shadow-panel focus:outline-none focus:ring-2 focus:ring-brand-300"
            >
              <div className="grid h-14 w-14 place-items-center rounded-2xl bg-brand-700 text-lg font-bold text-white shadow-soft">
                PR
              </div>
              <h3 className="mt-6 text-xl font-semibold text-surface-900">Propeller</h3>
              <p className="mt-2 text-sm leading-6 text-surface-700">
                Levantamentos com drone: atualização dos voos por site, volume mensal e mapa das áreas.
              </p>
              <span className="mt-auto pt-5 text-sm font-semibold text-brand-700 transition group-hover:text-brand-900">
                Acessar painel →
              </span>
            </Link>
          ) : null}
        </div>
      </div>
    </section>
  );
}
