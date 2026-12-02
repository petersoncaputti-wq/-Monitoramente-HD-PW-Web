-- Painéis (sistemas) liberados ao usuário padrão; administradores veem todos.
-- Quem já existia quando a coluna foi criada recebe todos; novos cadastros escolhem no formulário.
-- Pode rodar mais de uma vez: não altera quem já tem a coluna preenchida.
alter table app_users add column if not exists allowed_systems text[] not null
  default array['totvs', 'projectwise', 'kartado', 'propeller']::text[];
alter table app_users alter column allowed_systems set default '{}'::text[];
