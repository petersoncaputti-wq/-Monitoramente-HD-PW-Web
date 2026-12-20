import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { createKartadoTicketsRouter } from '../server/routes/kartado-tickets.mjs';
import {
  createTicketNotifier,
  planNotifications,
  describeChanges,
} from '../server/services/kartado-ticket-notify.service.mjs';
const db = new PGlite();
const CREATOR = '11111111-1111-4111-8111-111111111111';
const PEDRO = '44444444-4444-4444-8444-444444444444';
const OTHER_ADMIN = '55555555-5555-4555-8555-555555555555';
const PLAIN_USER = '66666666-6666-4666-8666-666666666666';
await db.exec(`create table app_users (id uuid primary key, email text not null, full_name text, role text not null, is_active boolean not null default true);
insert into app_users values
  ('${CREATOR}','criador@example.com','Criador','admin',true),
  ('${PEDRO}','pedro@example.com','Pedro','admin',true),
  ('${OTHER_ADMIN}','outro@example.com','','admin',true),
  ('${PLAIN_USER}','usuario@example.com','Usuário','user',true);`);
await db.exec(await readFile(new URL('../azure/kartado-tickets-schema.sql', import.meta.url), 'utf8'));
// Reexecutar a migração sobre uma base anterior preserva os registros.
await db.exec(
  "alter table kartado_tickets drop column kartado_case_number; alter table kartado_tickets add column priority text not null default 'Normal'; insert into kartado_tickets (id,case_number,unit_id,unit_name,subject,status,priority,opened_at,created_by,updated_by) values ('33333333-3333-4333-8333-333333333333','LEGADO','legacy','Legado','Legado','Novo','Normal',now(),'11111111-1111-4111-8111-111111111111','11111111-1111-4111-8111-111111111111')",
);
const schema = await readFile(new URL('../azure/kartado-tickets-schema.sql', import.meta.url), 'utf8');
await db.exec(schema);
await db.exec(schema);
assert.equal(
  (
    await db.query(
      "select column_name from information_schema.columns where table_name='kartado_tickets' and column_name='priority'",
    )
  ).rows.length,
  0,
);
assert.equal(
  (await db.query("select kartado_case_number from kartado_tickets where case_number='LEGADO'")).rows[0]
    .kartado_case_number,
  '',
);
await db.exec("delete from kartado_tickets where case_number='LEGADO'");
// Regras de destinatários, sem banco.
const base = { id: 't', case_number: 'X', subject: 'S', status: 'Novo', created_by: CREATOR, responsible_id: PEDRO };
assert.deepEqual(planNotifications({ after: base, actorId: CREATOR }), [{ userId: PEDRO, kind: 'assigned' }]);
assert.deepEqual(planNotifications({ after: { ...base, responsible_id: CREATOR }, actorId: CREATOR }), []);
assert.deepEqual(planNotifications({ before: base, after: { ...base }, actorId: PEDRO }), []);
assert.deepEqual(planNotifications({ before: base, after: { ...base, status: 'Aguardando' }, actorId: PEDRO }), [
  { userId: CREATOR, kind: 'updated' },
]);
assert.deepEqual(planNotifications({ before: base, after: { ...base, status: 'Aguardando' }, actorId: CREATOR }), [
  { userId: PEDRO, kind: 'updated' },
]);
assert.deepEqual(planNotifications({ before: base, after: { ...base, status: 'Aguardando' }, actorId: OTHER_ADMIN }), [
  { userId: PEDRO, kind: 'updated' },
  { userId: CREATOR, kind: 'updated' },
]);
assert.deepEqual(
  planNotifications({ before: base, after: { ...base, responsible_id: OTHER_ADMIN }, actorId: CREATOR }),
  [
    { userId: OTHER_ADMIN, kind: 'assigned' },
    { userId: PEDRO, kind: 'unassigned' },
  ],
);
assert.deepEqual(
  describeChanges({ opened_at: '2026-01-01T12:00:00Z' }, { opened_at: new Date('2026-01-01T12:00:00Z') }),
  [],
);

const mails = [];
const pending = [];
const notifier = createTicketNotifier({
  execute: (sql, args) => db.query(sql, args),
  sendMail: async (message) => {
    if (message.to === 'falha@example.com') throw new Error('SMTP indisponível');
    mails.push(message);
  },
  appOrigin: 'https://painel.example.com/',
  log: { info() {}, warn() {}, error() {} },
});
const settle = async () => {
  await Promise.all(pending.splice(0));
  return mails.splice(0);
};
const app = express();
app.use(express.json());
app.use(
  '/tickets',
  createKartadoTicketsRouter({
    execute: (sql, args) => db.query(sql, args),
    notify: (args) => {
      const run = notifier(args);
      pending.push(run);
      return run;
    },
    authenticate: (req, res, next) => {
      if (!req.headers.authorization) return res.sendStatus(401);
      const [role, who] = req.headers.authorization.split(':');
      const id = { pedro: PEDRO, outro: OTHER_ADMIN }[who] || CREATOR;
      req.user = { id, role, full_name: who === 'pedro' ? 'Pedro' : 'Criador', email: 'x@example.com' };
      next();
    },
    admin: (req, res, next) => (req.user.role === 'admin' ? next() : res.sendStatus(403)),
  }),
);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const url = `http://127.0.0.1:${server.address().port}/tickets`;
const body = {
  kartado_case_number: '  KART-001  ',
  case_number: 'K-001',
  unit_id: 'unit-a',
  unit_name: 'Unidade A',
  subject: 'Falha de acesso',
  status: 'Novo',
  opened_at: '2026-01-01T12:00:00Z',
};
const send = (role, data, id = '') =>
  fetch(url + id, {
    method: id ? 'PATCH' : 'POST',
    headers: { Authorization: role, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
try {
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await send('user', body)).status, 403);
  assert.equal((await send('admin', { ...body, unit_id: '' })).status, 400);
  assert.equal((await send('admin', { ...body, status: 'invalid' })).status, 400);
  assert.equal((await send('admin', { ...body, kartado_case_number: 'x'.repeat(101) })).status, 400);
  const created = await send('admin', body);
  assert.equal(created.status, 201);
  const row = await created.json();
  assert.equal(row.kartado_case_number, 'KART-001');
  assert.equal('priority' in row, false);
  assert.equal((await send('admin', body)).status, 409);
  assert.equal(
    (
      await send('admin', {
        ...body,
        kartado_case_number: undefined,
        case_number: 'K-002',
        unit_id: 'unit-b',
        unit_name: 'Unidade B',
      })
    ).status,
    201,
  );
  const read = async (unit) => (await fetch(url + unit, { headers: { Authorization: 'user' } })).json();
  assert.equal((await read('?unit=unit-a'))[0].kartado_case_number, 'KART-001');
  assert.equal((await read('?unit=unit-b'))[0].kartado_case_number, '');
  assert.equal((await read('')).length, 2);
  assert.equal((await read('?unit=unit-a')).length, 1);
  assert.equal((await read('?unit=missing')).length, 0);
  assert.equal((await send('user', body, '/' + row.id)).status, 403);
  assert.equal(
    (await send('admin', { ...body, status: 'Encerrado', closed_at: '2025-01-01' }, '/' + row.id)).status,
    400,
  );
  const explicitClose = '2026-01-03T15:30:00.000Z';
  const finalized = await send('admin', { ...body, status: 'Encerrado', closed_at: explicitClose }, '/' + row.id);
  assert.equal(finalized.status, 200);
  assert.equal((await finalized.json()).closed_at, explicitClose);
  assert.equal((await send('admin', { ...body, status: 'Encerrado', closed_at: 'invalid' }, '/' + row.id)).status, 400);
  assert.equal(
    (await send('admin', { ...body, status: 'Encerrado', closed_at: '2099-01-01T00:00:00Z' }, '/' + row.id)).status,
    400,
  );
  let updated = await (
    await send(
      'admin',
      { ...body, status: 'Encerrado', resolution: 'Resolvido', kartado_case_number: 'KART-002' },
      '/' + row.id,
    )
  ).json();
  assert.ok(updated.closed_at);
  assert.equal(updated.resolution, 'Resolvido');
  assert.equal(updated.kartado_case_number, 'KART-002');
  updated = await (
    await send(
      'admin',
      { ...body, status: 'Em atendimento', closed_at: updated.closed_at, kartado_case_number: '' },
      '/' + row.id,
    )
  ).json();
  assert.equal(updated.closed_at, null);
  assert.equal(updated.kartado_case_number, '');
  assert.equal((await send('admin', body, '/22222222-2222-4222-8222-222222222222')).status, 404);
  await settle();

  // Responsáveis e notificações por e-mail.
  const listed = await (await fetch(url + '/responsibles', { headers: { Authorization: 'admin' } })).json();
  assert.deepEqual(
    listed.map((r) => r.name),
    ['Criador', 'outro@example.com', 'Pedro'],
  );
  assert.equal((await fetch(url + '/responsibles', { headers: { Authorization: 'user' } })).status, 403);
  const ticket = { ...body, case_number: 'K-010', description: 'Linha 1\n<b>html</b>', responsible: 'ignorado' };
  assert.equal((await send('admin', { ...ticket, responsible_id: PLAIN_USER })).status, 400);
  assert.equal((await send('admin', { ...ticket, responsible_id: 'abc' })).status, 400);
  const createdForPedro = await send('admin', { ...ticket, responsible_id: PEDRO });
  assert.equal(createdForPedro.status, 201);
  const pedroTicket = await createdForPedro.json();
  assert.equal(pedroTicket.responsible, 'Pedro');
  assert.equal(pedroTicket.responsible_id, PEDRO);
  let sent = await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'pedro@example.com');
  assert.match(sent[0].subject, /atribuído a você: K-010/);
  assert.match(sent[0].text, /Criador criou este chamado/);
  assert.ok(sent[0].text.includes(`https://painel.example.com/kartado/chamados?chamado=${pedroTicket.id}`));
  assert.ok(sent[0].html.includes('&lt;b&gt;html&lt;/b&gt;') && !sent[0].html.includes('<b>html'));
  // Modelo "Linha do tempo": avatar com iniciais, evento de abertura, status e botão.
  assert.match(sent[0].html, />CR<\/div>/);
  assert.match(sent[0].html, /Chamado aberto/);
  assert.match(sent[0].html, /Chamado atribuído a você · /);
  assert.ok(sent[0].html.includes(`href="https://painel.example.com/kartado/chamados?chamado=${pedroTicket.id}"`));

  const edit = { ...ticket, responsible_id: PEDRO };
  // Pedro (responsável) altera → criador recebe.
  assert.equal((await send('admin:pedro', { ...edit, status: 'Em atendimento' }, '/' + pedroTicket.id)).status, 200);
  sent = await settle();
  assert.deepEqual(
    sent.map((m) => m.to),
    ['criador@example.com'],
  );
  assert.match(sent[0].subject, /Chamado alterado/);
  assert.match(sent[0].text, /Status: Novo → Em atendimento/);
  assert.match(sent[0].text, /Pedro alterou/);
  assert.match(sent[0].html, />PE<\/div>/);
  assert.match(sent[0].html, /Novo<\/span> &rarr; <strong[^>]*>Em atendimento<\/strong>/);
  assert.match(sent[0].html, /Chamado atualizado · /);
  // Criador altera → Pedro recebe.
  assert.equal(
    (await send('admin', { ...edit, status: 'Em atendimento', resolution: 'Ok' }, '/' + pedroTicket.id)).status,
    200,
  );
  sent = await settle();
  assert.deepEqual(
    sent.map((m) => m.to),
    ['pedro@example.com'],
  );
  assert.match(sent[0].text, /Solução\/observações: — → Ok/);
  // Salvar sem mudanças não envia nada.
  await send('admin', { ...edit, status: 'Em atendimento', resolution: 'Ok' }, '/' + pedroTicket.id);
  assert.equal((await settle()).length, 0);
  // Outro admin altera → os dois recebem.
  await send('admin:outro', { ...edit, status: 'Aguardando', resolution: 'Ok' }, '/' + pedroTicket.id);
  assert.deepEqual((await settle()).map((m) => m.to).sort(), ['criador@example.com', 'pedro@example.com']);
  // Troca de responsável → novo recebe atribuição, Pedro é avisado da transferência.
  await send(
    'admin',
    { ...edit, responsible_id: OTHER_ADMIN, status: 'Aguardando', resolution: 'Ok' },
    '/' + pedroTicket.id,
  );
  sent = await settle();
  assert.deepEqual(
    sent.map((m) => [m.to, m.subject.split(':')[0]]),
    [
      ['outro@example.com', '[Chamados Kartado] Chamado atribuído a você'],
      ['pedro@example.com', '[Chamados Kartado] Chamado transferido para outro responsável'],
    ],
  );
  // Responsável que deixou de ser admin continua válido nas edições; remover limpa o nome.
  await db.query("update app_users set role='user' where id=$1", [OTHER_ADMIN]);
  const kept = await send(
    'admin',
    { ...edit, responsible_id: OTHER_ADMIN, status: 'Encerrado', resolution: 'Ok' },
    '/' + pedroTicket.id,
  );
  assert.equal(kept.status, 200);
  await db.query("update app_users set role='admin' where id=$1", [OTHER_ADMIN]);
  const cleared = await (
    await send(
      'admin',
      { ...edit, responsible_id: '', responsible: 'Outro', status: 'Aguardando' },
      '/' + pedroTicket.id,
    )
  ).json();
  assert.equal(cleared.responsible_id, null);
  assert.equal(cleared.responsible, '');
  await settle();
  // Falha de SMTP não afeta o salvamento.
  await db.query("update app_users set email='falha@example.com' where id=$1", [PEDRO]);
  assert.equal((await send('admin', { ...edit, case_number: 'K-011' })).status, 201);
  assert.equal((await settle()).length, 0);
  // Uma base desatualizada deve informar a necessidade de migração.
  await db.exec('alter table kartado_tickets drop column kartado_case_number');
  const outdated = await send('admin', body, '/' + row.id);
  assert.equal(outdated.status, 503);
  assert.match((await outdated.json()).error, /precisa ser atualizada/);
  await db.exec(schema);
  const migrated = await send('admin', { ...body, kartado_case_number: 'KART-003' }, '/' + row.id);
  assert.equal(migrated.status, 200);
  assert.equal((await migrated.json()).kartado_case_number, 'KART-003');
  console.log(
    'Chamados Kartado: persistência, filtro por unidade, duplicidade, autenticação, permissões, encerramento/reabertura, responsáveis e notificações por e-mail aprovados.',
  );
} finally {
  await new Promise((r) => server.close(r));
  await db.close();
}
