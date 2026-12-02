import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import {
  hashPassword,
  parseSystems,
  passwordPolicyError,
  publicUser,
  requireAdmin,
  requireUser,
  SYSTEMS,
} from '../auth.mjs';
import { query, withTransaction } from '../db.mjs';
import { samlConfig } from '../services/saml.service.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LAST_ADMIN_ERROR = 'O sistema precisa de pelo menos um administrador ativo.';

class AdminUserError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Bloqueia (FOR UPDATE) os admins ativos: duas alterações simultâneas não
// conseguem, juntas, deixar o sistema sem administrador.
async function assertKeepsAnAdmin(run, targetId) {
  const admins = await run(`select id from app_users where role = 'admin' and is_active = true order by id for update`);
  const targetIsAdmin = admins.rows.some((row) => row.id === targetId);
  if (targetIsAdmin && admins.rows.length <= 1) throw new AdminUserError(409, LAST_ADMIN_ERROR);
}

// Painéis liberados. Administrador vê todos (a lista gravada fica completa);
// usuário padrão precisa de pelo menos um.
function systemsFor(role, value) {
  if (role === 'admin') return [...SYSTEMS];
  const systems = parseSystems(value);
  if (!systems?.length) throw new AdminUserError(400, 'Selecione pelo menos um painel para o usuário.');
  return systems;
}

// Configuração SAML inválida conta como desabilitada.
function samlEnabled(saml) {
  try {
    return Boolean(saml());
  } catch {
    return false;
  }
}

export function createAdminUsersRouter({
  execute = query,
  transaction = withTransaction,
  authenticate = requireUser,
  admin = requireAdmin,
  saml = samlConfig,
} = {}) {
  const router = Router();
  router.use(authenticate, admin);

  router.get('/', async (_request, response) => {
    let result;
    try {
      result = await execute(
        `select u.*, exists(select 1 from app_saml_identities i where i.user_id = u.id) as microsoft_linked
           from app_users u order by u.email asc`,
      );
    } catch (error) {
      // Banco sem a migração SAML: lista sem o status do vínculo Microsoft.
      if (error?.code !== '42P01') throw error;
      result = await execute('select * from app_users order by email asc');
    }
    response.json(result.rows.map((row) => ({ ...publicUser(row), microsoft_linked: row.microsoft_linked === true })));
  });

  router.post('/', async (request, response) => {
    const email = String(request.body?.email ?? '')
      .trim()
      .toLowerCase();
    const fullName = String(request.body?.fullName ?? '').trim() || null;
    const password = String(request.body?.password ?? '');
    const role = request.body?.role === 'admin' ? 'admin' : 'user';
    // Acesso somente Microsoft: senha local aleatória, que ninguém conhece. O vínculo com o
    // Entra é criado no primeiro login (mesmo e-mail). Pode ganhar senha depois, via redefinição.
    const microsoftOnly = request.body?.microsoftOnly === true;
    const systems = systemsFor(role, request.body?.systems);

    if (microsoftOnly && !samlEnabled(saml))
      throw new AdminUserError(400, 'O login Microsoft não está habilitado. Defina uma senha inicial.');
    const policyError = microsoftOnly ? null : passwordPolicyError(password);
    if (!email || policyError) {
      response.status(400).json({ error: email ? policyError : 'Informe o e-mail do usuário.' });
      return;
    }

    const result = await execute(
      `insert into app_users (email, full_name, password_hash, role, allowed_systems)
       values ($1, $2, $3, $4, $5)
       returning *`,
      [
        email,
        fullName,
        await hashPassword(microsoftOnly ? randomBytes(32).toString('base64url') : password),
        role,
        systems,
      ],
    );
    response.status(201).json(publicUser(result.rows[0]));
  });

  router.patch('/', async (request, response) => {
    const id = String(request.body?.id ?? '').trim();
    const fullName = String(request.body?.fullName ?? '').trim() || null;
    const role = request.body?.role === 'admin' ? 'admin' : 'user';
    if (!UUID.test(id)) throw new AdminUserError(400, 'ID de usuário inválido.');
    const systems = systemsFor(role, request.body?.systems);

    const user = await transaction(async (client) => {
      const run = (text, values) => client.query(text, values);
      if (role !== 'admin') await assertKeepsAnAdmin(run, id);
      const result = await run(
        `update app_users set full_name = $1, role = $2, allowed_systems = $3, updated_at = now()
          where id = $4 returning *`,
        [fullName, role, systems, id],
      );
      return result.rows[0];
    });

    if (!user) throw new AdminUserError(404, 'Usuário não encontrado.');
    response.json(publicUser(user));
  });

  // Redefinição de senha pelo admin (usuário esqueceu a senha). A própria senha
  // é trocada em "Minha conta", que exige a senha atual.
  router.patch('/password', async (request, response) => {
    const id = String(request.body?.id ?? '').trim();
    const password = String(request.body?.password ?? '');
    const requirePasswordChange = request.body?.requirePasswordChange === true;
    if (!UUID.test(id)) throw new AdminUserError(400, 'ID de usuário inválido.');
    if (id === request.user.id)
      throw new AdminUserError(400, 'Para trocar a sua própria senha, use "Minha conta" (exige a senha atual).');

    const policyError = passwordPolicyError(password);
    if (policyError) throw new AdminUserError(400, policyError);

    const passwordHash = await hashPassword(password);
    const updated = await transaction(async (client) => {
      const run = (text, values) => client.query(text, values);
      const result = await run(
        `update app_users set password_hash = $1, must_change_password = $2, updated_at = now()
          where id = $3 returning id`,
        [passwordHash, requirePasswordChange, id],
      );
      // Sessões abertas com a senha antiga deixam de valer.
      if (result.rows[0]) await run('delete from app_sessions where user_id = $1', [id]);
      return result.rows[0];
    });

    if (!updated) throw new AdminUserError(404, 'Usuário não encontrado.');
    response.status(204).end();
  });

  // Remove o vínculo com a conta Microsoft. No próximo login Microsoft, o vínculo é refeito
  // pelo e-mail (se o vínculo automático estiver ativo).
  router.delete('/microsoft-link', async (request, response) => {
    const id = String(request.body?.id ?? '').trim();
    if (!UUID.test(id)) throw new AdminUserError(400, 'ID de usuário inválido.');
    await execute('delete from app_saml_identities where user_id = $1', [id]);
    response.status(204).end();
  });

  router.delete('/', async (request, response) => {
    const id = String(request.body?.id ?? '').trim();
    if (!UUID.test(id)) throw new AdminUserError(400, 'ID de usuário inválido.');

    if (id === request.user.id) {
      response.status(400).json({ error: 'Você não pode excluir o próprio usuário.' });
      return;
    }

    const deleted = await transaction(async (client) => {
      const run = (text, values) => client.query(text, values);
      await assertKeepsAnAdmin(run, id);
      const result = await run('delete from app_users where id = $1 returning id', [id]);
      return result.rows[0];
    });

    if (!deleted) throw new AdminUserError(404, 'Usuário não encontrado.');
    response.json(deleted);
  });

  router.use((error, _request, response, next) => {
    if (error instanceof AdminUserError) return response.status(error.status).json({ error: error.message });
    if (error.code === '42P01')
      return response.status(503).json({ error: 'A estrutura do login Microsoft ainda não foi criada no banco.' });
    if (error.code === '42703')
      return response
        .status(503)
        .json({ error: 'A liberação de painéis ainda não foi criada no banco (rode npm run db:migrate).' });
    if (error.code === '23505') return response.status(409).json({ error: 'Já existe um usuário com este e-mail.' });
    next(error);
  });

  return router;
}

export default createAdminUsersRouter();
