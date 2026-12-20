import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { requireUser, requireAdmin } from '../auth.mjs';
import { query } from '../db.mjs';
import { createTicketNotifier } from '../services/kartado-ticket-notify.service.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function ticketValues(body) {
  const field = (key, required = false) => {
    const value = String(body[key] ?? '').trim();
    if ((required && !value) || value.length > 10000) throw new Error(`Campo inválido: ${key}.`);
    return value;
  };
  const kartadoCaseNumber = field('kartado_case_number');
  if (kartadoCaseNumber.length > 100) throw new Error('Chamado Kartado deve ter até 100 caracteres.');
  const status = field('status', true);
  if (!['Novo', 'Em atendimento', 'Aguardando', 'Encerrado'].includes(status)) throw new Error('Status inválido.');
  const opened = new Date(body.opened_at);
  if (!body.opened_at || Number.isNaN(opened.getTime()) || opened > new Date())
    throw new Error('Informe uma abertura válida, até o momento atual.');
  const closed = status === 'Encerrado' ? new Date(body.closed_at || new Date()) : null;
  if (closed && (Number.isNaN(closed.getTime()) || closed < opened || closed > new Date()))
    throw new Error('Fechamento inválido.');
  return [
    field('case_number', true),
    field('unit_id', true),
    field('unit_name', true),
    field('subject', true),
    field('description'),
    status,
    field('requester'),
    field('responsible'),
    field('resolution'),
    opened.toISOString(),
    closed?.toISOString() ?? null,
    kartadoCaseNumber,
  ];
}
export function createKartadoTicketsRouter({
  execute = query,
  authenticate = requireUser,
  admin = requireAdmin,
  notify = createTicketNotifier({ execute }),
} = {}) {
  const router = Router();
  router.use(authenticate);
  // Administradores ativos que podem ser definidos como responsáveis.
  router.get('/responsibles', admin, async (_req, res) => {
    const result = await execute(
      `select id, coalesce(nullif(trim(full_name), ''), email) as name, email
         from app_users where role = 'admin' and is_active = true order by lower(coalesce(nullif(trim(full_name), ''), email))`,
    );
    res.json(result.rows);
  });
  router.get('/', async (req, res) => {
    const unit = String(req.query.unit || '').trim();
    const result = await execute(
      `select * from kartado_tickets ${unit ? 'where unit_id=$1' : ''} order by opened_at desc`,
      unit ? [unit] : [],
    );
    res.json(result.rows);
  });
  async function save(req, res) {
    let values;
    try {
      values = ticketValues(req.body);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    const columns = [
      'case_number',
      'unit_id',
      'unit_name',
      'subject',
      'description',
      'status',
      'requester',
      'responsible',
      'resolution',
      'opened_at',
      'closed_at',
      'kartado_case_number',
    ];
    const editing = req.method === 'PATCH';
    if (editing && !UUID.test(req.params.id)) return res.status(400).json({ error: 'ID inválido.' });
    const responsibleId = String(req.body.responsible_id ?? '').trim() || null;
    if (responsibleId && !UUID.test(responsibleId)) return res.status(400).json({ error: 'Responsável inválido.' });
    const before = editing
      ? (await execute('select * from kartado_tickets where id=$1', [req.params.id])).rows[0]
      : null;
    if (editing && !before) return res.status(404).json({ error: 'Chamado não encontrado.' });
    if (responsibleId) {
      // Um responsável já gravado continua válido mesmo que deixe de ser admin; um novo precisa ser admin ativo.
      const keep = before?.responsible_id === responsibleId;
      const user = (
        await execute(
          `select coalesce(nullif(trim(full_name), ''), email) as name from app_users
            where id=$1 and is_active = true ${keep ? '' : "and role = 'admin'"}`,
          [responsibleId],
        )
      ).rows[0];
      if (!user && !keep) return res.status(400).json({ error: 'Responsável deve ser um administrador ativo.' });
      if (user) values[columns.indexOf('responsible')] = user.name;
    } else if (before?.responsible_id) {
      // Responsável removido: não deixa o nome antigo como texto solto.
      values[columns.indexOf('responsible')] = '';
    }
    const params = [...values, responsibleId, req.user.id];
    const n = params.length;
    const result = editing
      ? await execute(
          `update kartado_tickets set ${[...columns, 'responsible_id'].map((c, i) => `${c}=$${i + 1}`).join(',')},updated_at=now(),updated_by=$${n} where id=$${n + 1} returning *`,
          [...params, req.params.id],
        )
      : await execute(
          `insert into kartado_tickets (${columns.join(',')},responsible_id,created_by,updated_by,id) values (${params.map((_, i) => `$${i + 1}`).join(',')},$${n},$${n + 1}) returning *`,
          [...params, randomUUID()],
        );
    const saved = result.rows[0];
    if (!saved) return res.status(404).json({ error: 'Chamado não encontrado.' });
    res.status(editing ? 200 : 201).json(saved);
    // Envio em segundo plano: falha de e-mail não afeta o chamado já gravado.
    Promise.resolve()
      .then(() => notify({ before, after: saved, actor: req.user }))
      .catch((error) => console.error(`[chamados-kartado] Falha nas notificações: ${error.message}`));
  }
  router.post('/', admin, save);
  router.patch('/:id', admin, save);
  router.use((error, _req, res, next) => {
    if (error.code === '42703')
      return res.status(503).json({
        error:
          'A base de chamados Kartado precisa ser atualizada. Execute a migra\u00e7\u00e3o de chamados Kartado no servidor.',
      });
    if (error.code === '42P01')
      return res.status(503).json({ error: 'A base de chamados Kartado ainda precisa ser preparada.' });
    if (error.code === '23505')
      return res.status(409).json({ error: 'Já existe um chamado com esse número nesta unidade.' });
    next(error);
  });
  return router;
}
export default createKartadoTicketsRouter();
