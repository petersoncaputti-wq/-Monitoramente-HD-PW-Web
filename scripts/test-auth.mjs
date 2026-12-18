import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { createSessionStore, hashPassword, requireAdmin, userSystems, parseSystems } from '../server/auth.mjs';
import { createAuthRouter } from '../server/routes/auth.mjs';
import { createAdminUsersRouter } from '../server/routes/admin-users.mjs';
import { createSystemAccess, systemForPath } from '../server/system-access.mjs';

// Usa o schema real de usuários/sessões (trecho inicial de azure/schema.sql).
const schema = readFileSync(new URL('../azure/schema.sql', import.meta.url), 'utf8');
const db = new PGlite();
await db.exec(schema.slice(0, schema.indexOf('create table if not exists storage_imports')));

const execute = (text, values) => db.query(text, values);
const transaction = async (callback) => {
  await db.exec('begin');
  try {
    const result = await callback({ query: execute });
    await db.exec('commit');
    return result;
  } catch (error) {
    await db.exec('rollback');
    throw error;
  }
};
const pass = (_req, _res, next) => next();
const sessions = createSessionStore(execute);

const app = express();
app.use(express.json());
app.use(createSystemAccess({ authenticate: sessions.authenticateRequest }));
// Rotas de dados de mentira, uma por sistema, para testar a liberação de painéis.
for (const path of ['/api/propeller/resumo', '/api/data/mgi-imports', '/api/data/storage', '/api/kartado-audit/config'])
  app.get(path, sessions.requireUser, (_req, res) => res.json({ ok: true }));
app.use('/auth', createAuthRouter({ execute, transaction, sessions, loginThrottle: pass, passwordThrottle: pass }));
app.use(
  '/admin-users',
  createAdminUsersRouter({ execute, transaction, authenticate: sessions.requireUser, admin: requireAdmin }),
);
app.use(
  '/admin-users-saml',
  createAdminUsersRouter({
    execute,
    transaction,
    authenticate: sessions.requireUser,
    admin: requireAdmin,
    saml: () => ({ tenant: 'teste' }),
  }),
);
app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: 'interno' });
});
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function call(method, path, { body, cookie } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    cookie: response.headers.get('set-cookie')?.split(';')[0],
  };
}
const login = (email, password) => call('POST', '/auth/login', { body: { email, password } });
const elapsed = async (fn) => {
  const start = performance.now();
  await fn();
  return performance.now() - start;
};

const ADMIN_PASSWORD = 'senha-admin-forte-123';
const insertUser = async (email, role, password = ADMIN_PASSWORD) =>
  (
    await execute('insert into app_users (email, password_hash, role) values ($1, $2, $3) returning id', [
      email,
      await hashPassword(password),
      role,
    ])
  ).rows[0].id;

try {
  const adminId = await insertUser('admin@teste.local', 'admin');
  const userId = await insertUser('usuario@teste.local', 'user');

  // 1. Login: e-mail inexistente custa o mesmo bcrypt que senha errada.
  assert.equal((await login('admin@teste.local', 'errada')).status, 401);
  assert.equal((await login('ninguem@teste.local', 'errada')).status, 401); // aquece o hash descartável
  const wrongPasswordMs = await elapsed(() => login('admin@teste.local', 'errada'));
  const unknownEmailMs = await elapsed(() => login('ninguem@teste.local', 'errada'));
  assert.ok(
    unknownEmailMs > wrongPasswordMs * 0.5,
    `e-mail inexistente respondeu rápido demais (${unknownEmailMs.toFixed(0)}ms vs ${wrongPasswordMs.toFixed(0)}ms)`,
  );

  // O prazo da sessão não é reduzido por inatividade.
  const limit = Date.now() + 2 * 60 * 60_000;
  const token = await sessions.createSession(userId, { expiresAt: limit });
  const cookie = 'monitoramento_session=' + token;
  await execute("update app_sessions set created_at=now()-interval '45 minutes' where user_id=$1", [userId]);
  const current = await call('GET', '/auth/me', { cookie });
  assert.equal(current.status, 200);
  assert.ok(current.body.remainingMs > 60 * 60_000);
  assert.equal((await fetch(base + '/auth/me', { headers: { cookie, 'X-Panel-Tab': 'outra-aba' } })).status, 401);
  await execute("update app_sessions set expires_at=now()-interval '1 second' where user_id=$1", [userId]);
  assert.equal((await call('GET', '/auth/me', { cookie })).status, 401);
  await sessions.deleteSession(token);

  // 2. Sessões expiradas são removidas no próximo login.
  await execute(
    `insert into app_sessions (token_hash, user_id, expires_at) values ('expirada', $1, now() - interval '1 day')`,
    [userId],
  );
  const first = await login('admin@teste.local', ADMIN_PASSWORD);
  assert.equal(first.status, 200);
  assert.equal(
    (await execute(`select count(*)::int as n from app_sessions where token_hash = 'expirada'`)).rows[0].n,
    0,
  );
  const second = await login('admin@teste.local', ADMIN_PASSWORD);
  assert.equal((await call('GET', '/auth/me', { cookie: second.cookie })).status, 200);

  // 3. Troca de senha exige a senha atual e respeita a política.
  const change = (cookie, body) => call('PATCH', '/auth/password', { cookie, body });
  const NEW_PASSWORD = 'nova-senha-muito-forte-456';
  assert.equal((await change(first.cookie, { password: NEW_PASSWORD })).status, 400);
  const wrong = await change(first.cookie, { currentPassword: 'chute', password: NEW_PASSWORD });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error, 'Senha atual incorreta.');
  assert.equal((await change(first.cookie, { currentPassword: ADMIN_PASSWORD, password: 'curta' })).status, 400);
  assert.equal((await change(first.cookie, { currentPassword: ADMIN_PASSWORD, password: 'a'.repeat(73) })).status, 400);
  assert.equal((await change(undefined, { currentPassword: ADMIN_PASSWORD, password: NEW_PASSWORD })).status, 401);
  assert.equal((await change(first.cookie, { currentPassword: ADMIN_PASSWORD, password: NEW_PASSWORD })).status, 204);

  // 4. Depois da troca: só a sessão atual continua válida.
  assert.equal((await call('GET', '/auth/me', { cookie: first.cookie })).status, 200);
  assert.equal((await call('GET', '/auth/me', { cookie: second.cookie })).status, 401);
  assert.equal((await login('admin@teste.local', ADMIN_PASSWORD)).status, 401);
  assert.equal((await login('admin@teste.local', NEW_PASSWORD)).status, 200);

  // 5. Último admin não pode ser rebaixado nem excluído.
  const adminCookie = first.cookie;
  const demoteSelf = await call('PATCH', '/admin-users', {
    cookie: adminCookie,
    body: { id: adminId, role: 'user', systems: ['kartado'] },
  });
  assert.equal(demoteSelf.status, 409);
  assert.match(demoteSelf.body.error, /pelo menos um administrador/);
  assert.equal((await call('DELETE', '/admin-users', { cookie: adminCookie, body: { id: adminId } })).status, 400);

  // 6. Com um segundo admin, rebaixar o primeiro é permitido.
  const created = await call('POST', '/admin-users', {
    cookie: adminCookie,
    body: { email: 'admin2@teste.local', password: 'outra-senha-forte-789', role: 'admin' },
  });
  assert.equal(created.status, 201);
  assert.equal(
    (
      await call('POST', '/admin-users', {
        cookie: adminCookie,
        body: { email: 'admin2@teste.local', password: 'outra-senha-forte-789', systems: ['kartado'] },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await call('POST', '/admin-users', {
        cookie: adminCookie,
        body: { email: 'x@teste.local', password: 'curta', systems: ['kartado'] },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('PATCH', '/admin-users', {
        cookie: adminCookie,
        body: { id: adminId, role: 'user', systems: ['kartado'] },
      })
    ).status,
    200,
  );
  assert.equal(
    (await call('GET', '/admin-users', { cookie: adminCookie })).status,
    403,
    'rebaixado perde acesso imediatamente',
  );

  // 7. O novo admin agora é o único: também protegido.
  const admin2 = await login('admin2@teste.local', 'outra-senha-forte-789');
  assert.equal(
    (
      await call('PATCH', '/admin-users', {
        cookie: admin2.cookie,
        body: { id: created.body.id, role: 'user', systems: ['kartado'] },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await call('PATCH', '/admin-users', {
        cookie: admin2.cookie,
        body: { id: 'nao-e-uuid', role: 'user', systems: ['kartado'] },
      })
    ).status,
    400,
  );
  assert.equal(
    (await call('DELETE', '/admin-users', { cookie: admin2.cookie, body: { id: 'nao-e-uuid' } })).status,
    400,
  );
  assert.equal(
    (
      await call('PATCH', '/admin-users', {
        cookie: admin2.cookie,
        body: { id: '00000000-0000-4000-8000-000000000000', role: 'user', systems: ['kartado'] },
      })
    ).status,
    404,
  );
  // 8. Admin redefine a senha de quem esqueceu: sem senha atual, encerra as sessões do usuário.
  const reset = (cookie, body) => call('PATCH', '/admin-users/password', { cookie, body });
  const RESET_PASSWORD = 'senha-redefinida-pelo-admin';
  const userSession = await login('usuario@teste.local', ADMIN_PASSWORD);
  assert.equal(userSession.status, 200);
  assert.equal((await reset(userSession.cookie, { id: adminId, password: RESET_PASSWORD })).status, 403);
  assert.equal((await reset(undefined, { id: userId, password: RESET_PASSWORD })).status, 401);
  assert.equal((await reset(admin2.cookie, { id: 'nao-e-uuid', password: RESET_PASSWORD })).status, 400);
  assert.equal((await reset(admin2.cookie, { id: userId, password: 'curta' })).status, 400);
  assert.equal((await reset(admin2.cookie, { id: created.body.id, password: RESET_PASSWORD })).status, 400);
  assert.equal(
    (await reset(admin2.cookie, { id: '00000000-0000-4000-8000-000000000000', password: RESET_PASSWORD })).status,
    404,
  );
  assert.equal((await reset(admin2.cookie, { id: userId, password: RESET_PASSWORD })).status, 204);
  assert.equal((await call('GET', '/auth/me', { cookie: userSession.cookie })).status, 401);
  assert.equal((await login('usuario@teste.local', ADMIN_PASSWORD)).status, 401);
  assert.equal((await login('usuario@teste.local', RESET_PASSWORD)).status, 200);
  assert.equal((await call('GET', '/auth/me', { cookie: admin2.cookie })).status, 200, 'sessão do admin segue válida');

  // 9. Usuário "somente Microsoft": exige SAML habilitado e não tem senha local utilizável.
  const microsoftOnly = (path) =>
    call('POST', path, {
      cookie: admin2.cookie,
      body: { email: 'corporativo@teste.local', microsoftOnly: true, systems: ['kartado'] },
    });
  assert.equal((await microsoftOnly('/admin-users')).status, 400, 'SAML desabilitado');
  const corporate = await microsoftOnly('/admin-users-saml');
  assert.equal(corporate.status, 201);
  assert.equal((await login('corporativo@teste.local', 'qualquer-senha-123')).status, 401);
  const listed = await call('GET', '/admin-users', { cookie: admin2.cookie });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.find((user) => user.email === 'corporativo@teste.local').microsoft_linked, false);
  assert.equal(
    (await call('DELETE', '/admin-users/microsoft-link', { cookie: admin2.cookie, body: { id: 'x' } })).status,
    400,
  );

  // 9. "Exigir troca no próximo acesso": só /auth/me e /auth/password atendem até a troca.
  const TEMP_PASSWORD = 'senha-temporaria-123';
  const FINAL_PASSWORD = 'senha-escolhida-pelo-usuario';
  assert.equal(
    (await reset(admin2.cookie, { id: userId, password: TEMP_PASSWORD, requirePasswordChange: true })).status,
    204,
  );
  const pending = await login('usuario@teste.local', TEMP_PASSWORD);
  assert.equal(pending.status, 200);
  assert.equal(pending.body.profile.must_change_password, true);
  assert.equal((await call('GET', '/auth/me', { cookie: pending.cookie })).body.profile.must_change_password, true);
  const blocked = await call('GET', '/admin-users', { cookie: pending.cookie });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'PASSWORD_CHANGE_REQUIRED');
  assert.equal(
    (await call('PATCH', '/auth/me', { cookie: pending.cookie, body: { fullName: 'x' } })).body.code,
    'PASSWORD_CHANGE_REQUIRED',
  );
  assert.equal(
    (await change(pending.cookie, { currentPassword: TEMP_PASSWORD, password: FINAL_PASSWORD })).status,
    204,
  );
  const afterChange = await call('GET', '/auth/me', { cookie: pending.cookie });
  assert.equal(afterChange.body.profile.must_change_password, false);
  assert.equal((await call('PATCH', '/auth/me', { cookie: pending.cookie, body: { fullName: 'x' } })).status, 200);
  assert.equal((await login('usuario@teste.local', FINAL_PASSWORD)).body.profile.must_change_password, false);

  // 10. Painéis por usuário: o padrão só acessa os sistemas liberados; admin acessa todos.
  assert.deepEqual(userSystems({ role: 'user', allowed_systems: ['totvs'] }), ['mgi']);
  assert.deepEqual(parseSystems(['totvs', 'mgi']), ['mgi']);
  for (const path of ['/api/data/totvs-imports', '/api/totvs', '/api/mgi']) assert.equal(systemForPath(path), 'mgi');
  assert.equal(systemForPath('/api/data/mgi-imports'), 'mgi');
  assert.equal(systemForPath('/api/data/pw-users/portal'), 'projectwise');
  assert.equal(systemForPath('/API/Propeller/resumo/'), 'propeller');
  assert.equal(systemForPath('/api/kartado-tickets/x'), 'kartado');
  assert.equal(systemForPath('/api/propellerx'), null);
  assert.equal(systemForPath('/api/auth/me'), null);
  const createStandard = (body) => call('POST', '/admin-users', { cookie: admin2.cookie, body });
  const PW_PASSWORD = 'senha-usuario-pw-123';
  const noSystems = await createStandard({ email: 'pw@teste.local', password: PW_PASSWORD, role: 'user' });
  assert.equal(noSystems.status, 400, 'usuário padrão precisa de ao menos um painel');
  assert.equal(
    (await createStandard({ email: 'pw@teste.local', password: PW_PASSWORD, systems: ['xyz'] })).status,
    400,
  );
  const pwUser = await createStandard({
    email: 'pw@teste.local',
    password: PW_PASSWORD,
    systems: ['projectwise', 'projectwise', 'invalido'],
  });
  assert.equal(pwUser.status, 201);
  assert.deepEqual(pwUser.body.systems, ['projectwise']);
  const pw = await login('pw@teste.local', PW_PASSWORD);
  assert.deepEqual(pw.body.profile.systems, ['projectwise']);
  assert.deepEqual((await call('GET', '/auth/me', { cookie: pw.cookie })).body.profile.systems, ['projectwise']);
  assert.equal((await call('GET', '/api/data/storage', { cookie: pw.cookie })).status, 200);
  const forbidden = await call('GET', '/api/data/mgi-imports', { cookie: pw.cookie });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, 'SYSTEM_FORBIDDEN');
  assert.equal((await call('GET', '/api/propeller/resumo', { cookie: pw.cookie })).status, 403);
  assert.equal((await call('GET', '/api/kartado-audit/config', { cookie: pw.cookie })).status, 403);
  assert.equal((await call('GET', '/api/propeller/resumo')).status, 401, 'sem sessão continua 401');
  for (const path of ['/api/data/storage', '/api/data/mgi-imports', '/api/propeller/resumo'])
    assert.equal((await call('GET', path, { cookie: admin2.cookie })).status, 200, `admin acessa ${path}`);
  // A troca vale na hora, sem novo login.
  const switched = await call('PATCH', '/admin-users', {
    cookie: admin2.cookie,
    body: { id: pwUser.body.id, role: 'user', systems: ['propeller'] },
  });
  assert.deepEqual(switched.body.systems, ['propeller']);
  assert.equal((await call('GET', '/api/data/storage', { cookie: pw.cookie })).status, 403);
  assert.equal((await call('GET', '/api/propeller/resumo', { cookie: pw.cookie })).status, 200);
  assert.equal(
    (
      await call('PATCH', '/admin-users', {
        cookie: admin2.cookie,
        body: { id: pwUser.body.id, role: 'user', systems: [] },
      })
    ).status,
    400,
  );
  // Promovido a admin: todos os painéis.
  const promoted = await call('PATCH', '/admin-users', {
    cookie: admin2.cookie,
    body: { id: pwUser.body.id, role: 'admin' },
  });
  assert.deepEqual(promoted.body.systems, ['mgi', 'projectwise', 'kartado', 'propeller']);
  // Quem já existia antes da coluna (default da migração) recebe todos; novos cadastros diretos, nenhum.
  const legacy = await execute(`select column_default from information_schema.columns
     where table_name = 'app_users' and column_name = 'allowed_systems'`);
  assert.match(legacy.rows[0].column_default, /'\{\}'/);
  assert.equal(
    (await call('DELETE', '/admin-users', { cookie: admin2.cookie, body: { id: pwUser.body.id } })).status,
    200,
  );

  assert.equal((await call('DELETE', '/admin-users', { cookie: admin2.cookie, body: { id: userId } })).status, 200);
  const remainingAdmins = await execute(`select count(*)::int as n from app_users where role = 'admin' and is_active`);
  assert.equal(remainingAdmins.rows[0].n, 1);
} finally {
  server.close();
  await db.close();
}

console.log(
  'Auth: senha atual obrigatória, encerramento de outras sessões, política de senha, tempo constante no login, limpeza de sessões expiradas, redefinição de senha pelo admin, troca obrigatória no próximo acesso, painéis por usuário e proteção do último admin: OK.',
);
