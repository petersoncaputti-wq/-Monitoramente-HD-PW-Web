// Acesso por sistema: o usuário padrão só vê os painéis liberados no cadastro;
// administradores veem todos. A checagem fica aqui, num só lugar, pela rota da API.
import { authenticateRequest as defaultAuthenticate, SYSTEMS, userSystems } from './auth.mjs';

export { SYSTEMS, userSystems };

// Rota da API → sistema. A primeira que casar vale (as mais específicas vêm antes).
// Rotas fora da lista (login, administração, leituras por token) não dependem de sistema.
export const SYSTEM_ROUTES = [
  ['/api/data/totvs-imports', 'mgi'],
  ['/api/data/mgi-imports', 'mgi'],
  ['/api/data', 'projectwise'],
  ['/api/tickets', 'projectwise'],
  ['/api/storage-import', 'projectwise'],
  ['/api/pw-users-import', 'projectwise'],
  ['/api/e365-import', 'projectwise'],
  ['/api/totvs', 'mgi'],
  ['/api/mgi', 'mgi'],
  ['/api/kartado-eco', 'kartado'],
  ['/api/kartado-tickets', 'kartado'],
  ['/api/v1/kartado', 'kartado'],
  ['/api/kartado-audit', 'kartado'],
  ['/api/kartado-inventory', 'kartado'],
  ['/api/kartado-reporting-details', 'kartado'],
  ['/api/kartado-reporting-map', 'kartado'],
  ['/api/propeller', 'propeller'],
];

export function systemForPath(path) {
  const clean = String(path || '')
    .toLowerCase()
    .replace(/\/+$/, '');
  return SYSTEM_ROUTES.find(([prefix]) => clean === prefix || clean.startsWith(`${prefix}/`))?.[1] ?? null;
}

export function createSystemAccess({ authenticate = defaultAuthenticate } = {}) {
  return async function systemAccess(request, response, next) {
    const system = systemForPath(request.path);
    if (!system) return next();
    try {
      const user = request.user ?? (await authenticate(request));
      // Sem sessão: a própria rota responde 401 (ou aceita, se for pública).
      if (!user) return next();
      request.user = user;
      if (!userSystems(user).includes(system)) {
        return response
          .status(403)
          .json({ code: 'SYSTEM_FORBIDDEN', error: 'Seu usuário não tem acesso a este painel.' });
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
