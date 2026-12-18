import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { query } from './db.mjs';

const COOKIE_NAME = 'monitoramento_session';

// Sistemas (painéis) que podem ser liberados por usuário. A checagem por rota fica em system-access.mjs.
export const SYSTEMS = ['mgi', 'projectwise', 'kartado', 'propeller'];
const SESSION_TTL_DAYS = Number(process.env.SESSION_TTL_DAYS || 1);

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

// Identificador de correlação da aba. Nunca enviar o cookie ou o hash armazenado no banco.
export function tabId(token) {
  return hashToken('tab:' + token);
}

function readCookies(header = '') {
  return Object.fromEntries(
    header
      .split(';')
      .map((part) => part.trim().split('='))
      .filter(([name]) => name)
      .map(([name, ...value]) => [name, decodeURIComponent(value.join('='))]),
  );
}

export function getSessionToken(request) {
  return readCookies(request.headers.cookie)[COOKIE_NAME] || '';
}

export function setSessionCookie(response, token) {
  response.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
  });
}

export function clearSessionCookie(response) {
  response.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
  });
}

// Sessões no banco. A fábrica permite testes com outro executor (ex.: PGlite);
// os exports abaixo mantêm a API usada pelas rotas.
export function createSessionStore(execute = query) {
  async function createSession(userId, options = {}) {
    const defaultExpiry = Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
    const expiresAt = new Date(Math.min(defaultExpiry, options.expiresAt ?? defaultExpiry));
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())
      throw new Error('Expiração de sessão inválida.');

    const token = randomBytes(32).toString('base64url');
    // Limpeza oportunista: sessões expiradas não têm mais uso (índice em expires_at).
    await execute('delete from app_sessions where expires_at <= now()');
    await execute(
      `insert into app_sessions (token_hash, user_id, expires_at)
       values ($1, $2, $3)`,
      [hashToken(token), userId, expiresAt],
    );

    return token;
  }

  async function deleteSession(token) {
    if (token) {
      await execute('delete from app_sessions where token_hash = $1', [hashToken(token)]);
    }
  }

  // Encerra as demais sessões do usuário (ex.: após troca de senha).
  async function deleteOtherSessions(userId, currentToken, executor = execute) {
    await executor('delete from app_sessions where user_id = $1 and token_hash <> $2', [
      userId,
      hashToken(currentToken || ''),
    ]);
  }

  async function authenticateRequest(request) {
    const token = getSessionToken(request);

    if (!token) {
      return null;
    }

    const result = await execute(
      `select s.expires_at as session_expiry, u.id, u.email, u.full_name, u.role, u.must_change_password, u.created_at, u.updated_at,
              to_jsonb(u) -> 'allowed_systems' as allowed_systems
         from app_sessions s
         join app_users u on u.id = s.user_id
        where s.token_hash = $1
          and s.expires_at > now()
          and u.is_active = true`,
      [hashToken(token)],
    );

    return result.rows[0] ?? null;
  }

  // Enquanto a troca de senha exigida pelo admin estiver pendente, só as rotas
  // montadas com allowPendingPasswordChange (ex.: /auth/me e /auth/password) atendem.
  function createRequireUser({ allowPendingPasswordChange = false } = {}) {
    return async function requireUser(request, response, next) {
      try {
        // Reaproveita o usuário já autenticado nesta requisição (ex.: pela checagem de sistema).
        const user = request.user ?? (await authenticateRequest(request));

        if (!user) {
          response.status(401).json({ error: 'Sessão ausente ou expirada.' });
          return;
        }

        if (user.must_change_password && !allowPendingPasswordChange) {
          response.status(403).json({ code: 'PASSWORD_CHANGE_REQUIRED', error: 'Troque a sua senha para continuar.' });
          return;
        }

        request.user = user;
        next();
      } catch (error) {
        next(error);
      }
    };
  }

  const requireUser = createRequireUser();
  const requireUserPendingPasswordOk = createRequireUser({ allowPendingPasswordChange: true });

  return {
    authenticateRequest,
    createSession,
    deleteOtherSessions,
    deleteSession,
    requireUser,
    requireUserPendingPasswordOk,
  };
}

const defaultSessions = createSessionStore();
export const {
  authenticateRequest,
  createSession,
  deleteOtherSessions,
  deleteSession,
  requireUser,
  requireUserPendingPasswordOk,
} = defaultSessions;

export function requireAdmin(request, response, next) {
  if (request.user?.role !== 'admin') {
    response.status(403).json({ error: 'Acesso restrito a administradores.' });
    return;
  }

  next();
}

export async function verifyPassword(password, passwordHash) {
  return bcrypt.compare(password, passwordHash);
}

// Quando o usuário não existe (ou não tem senha local), compara com um hash
// descartável de mesmo custo: o tempo de resposta não revela e-mails cadastrados.
let dummyHash;
export async function verifyPasswordOrDummy(password, passwordHash) {
  if (passwordHash) return verifyPassword(password, passwordHash);
  dummyHash ??= hashPassword(randomBytes(32).toString('hex'));
  await verifyPassword(password, await dummyHash);
  return false;
}

// bcrypt ignora silenciosamente o que passa de 72 bytes; recusa em vez de truncar.
export function passwordPolicyError(password) {
  if (password.length < 12) return 'A senha deve ter pelo menos 12 caracteres.';
  if (Buffer.byteLength(password, 'utf8') > 72)
    return 'A senha deve ter no máximo 72 bytes (cerca de 72 caracteres sem acentos).';
  return null;
}

export async function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

export function publicUser(user) {
  return {
    created_at: user.created_at,
    email: user.email,
    full_name: user.full_name,
    id: user.id,
    must_change_password: Boolean(user.must_change_password),
    role: user.role,
    systems: userSystems(user),
    updated_at: user.updated_at,
  };
}

// Sistemas efetivos do usuário. Sem a coluna allowed_systems (banco ainda sem a
// migração), mantém o comportamento anterior: todos.
export function userSystems(user) {
  if (!user) return [];
  if (user.role === 'admin') return [...SYSTEMS];
  const allowed = user.allowed_systems;
  if (allowed == null) return [...SYSTEMS];
  return parseSystems(allowed) ?? [];
}

/** Lista recebida do formulário → sistemas válidos, sem repetição; null se não for lista. */
export function parseSystems(value) {
  if (!Array.isArray(value)) return null;
  return SYSTEMS.filter((system) => value.includes(system) || (system === 'mgi' && value.includes('totvs')));
}
