// Painéis por usuário: cria app_users.allowed_systems. Em produção o banco fica em rede
// privada; rode pelo SSH do App Service: node scripts/migrate-panel-access.mjs
import { readFile } from 'node:fs/promises';
import { createPool } from '../server/db.mjs';
const pool = createPool({ migration: true });
try {
  await pool.query(await readFile(new URL('../azure/panel-access-schema.sql', import.meta.url), 'utf8'));
  const { rows } = await pool.query(
    `select count(*)::int as total,
            count(*) filter (where role = 'user' and cardinality(allowed_systems) = 0)::int as sem_painel
       from app_users`,
  );
  console.log(`Painéis por usuário prontos. Usuários: ${rows[0].total}; padrão sem painel: ${rows[0].sem_painel}.`);
} finally {
  await pool.end();
}
