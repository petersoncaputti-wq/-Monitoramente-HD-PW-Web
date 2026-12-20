import nodemailer from 'nodemailer';

// Notificações por e-mail dos chamados Kartado.
// Regra: quem fez a ação nunca recebe; "a outra parte" (criador e/ou responsável) recebe.
//  - Criação: o responsável recebe "chamado atribuído".
//  - Alteração: criador e responsável recebem as mudanças (exceto quem alterou).
//  - Troca de responsável: o novo recebe "chamado atribuído"; o anterior é avisado da troca.

const FIELDS = [
  ['case_number', 'Número'],
  ['kartado_case_number', 'Chamado Kartado'],
  ['unit_name', 'Unidade'],
  ['subject', 'Assunto'],
  ['description', 'Descrição'],
  ['status', 'Status'],
  ['requester', 'Solicitante'],
  ['responsible', 'Responsável'],
  ['resolution', 'Solução/observações'],
  ['opened_at', 'Abertura'],
  ['closed_at', 'Fechamento'],
];
const DATE_FIELDS = new Set(['opened_at', 'closed_at']);

function display(key, value) {
  if (value === null || value === undefined || value === '') return '—';
  if (DATE_FIELDS.has(key)) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });
  }
  return String(value);
}

function comparable(key, value) {
  if (value === null || value === undefined || value === '') return '';
  if (DATE_FIELDS.has(key)) {
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? String(value) : String(time);
  }
  return String(value);
}

export function describeChanges(before, after) {
  return FIELDS.filter(([key]) => comparable(key, before[key]) !== comparable(key, after[key])).map(([key, label]) => ({
    key,
    label,
    from: display(key, before[key]),
    to: display(key, after[key]),
  }));
}

// Retorna [{ userId, kind: 'assigned' | 'updated' | 'unassigned' }] sem duplicar destinatários.
export function planNotifications({ before, after, actorId }) {
  const plan = new Map();
  const add = (userId, kind) => {
    if (!userId || userId === actorId || plan.has(userId)) return;
    plan.set(userId, kind);
  };
  if (!before) {
    add(after.responsible_id, 'assigned');
    return [...plan].map(([userId, kind]) => ({ userId, kind }));
  }
  if (describeChanges(before, after).length === 0 && before.responsible_id === after.responsible_id) return [];
  if (after.responsible_id && after.responsible_id !== before.responsible_id) add(after.responsible_id, 'assigned');
  if (before.responsible_id && before.responsible_id !== after.responsible_id) add(before.responsible_id, 'unassigned');
  add(after.responsible_id, 'updated');
  add(after.created_by, 'updated');
  return [...plan].map(([userId, kind]) => ({ userId, kind }));
}

const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

export function buildMessage({ kind, ticket, before, actorName, link, now = new Date() }) {
  const ref = `${ticket.case_number} — ${ticket.subject}`;
  const subjects = {
    assigned: `[Chamados Kartado] Chamado atribuído a você: ${ref}`,
    updated: `[Chamados Kartado] Chamado alterado: ${ref}`,
    unassigned: `[Chamados Kartado] Chamado transferido para outro responsável: ${ref}`,
  };
  const intros = {
    assigned: before
      ? `${actorName} definiu você como responsável por este chamado.`
      : `${actorName} criou este chamado com você como responsável.`,
    updated: `${actorName} alterou este chamado.`,
    unassigned: `${actorName} transferiu este chamado para ${ticket.responsible || 'outro responsável'}.`,
  };
  const summary = [
    ['Unidade', ticket.unit_name],
    ['Responsável', ticket.responsible],
    ['Solicitante', ticket.requester],
    ['Chamado Kartado', ticket.kartado_case_number],
    ['Abertura', display('opened_at', ticket.opened_at)],
    ['Status', ticket.status],
  ].map(([label, value]) => [label, value || '—']);
  const changes = before ? describeChanges(before, ticket) : [];
  const when = new Date(now).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'short',
  });
  // Linha do tempo: cada alteração é um evento; na criação, um único evento "Chamado aberto".
  const events = changes.length
    ? changes
    : [{ label: 'Chamado aberto', from: '', to: ticket.description || ticket.subject }];

  const text = [
    intros[kind],
    '',
    `Chamado ${ref}`,
    ...summary.map(([l, v]) => `${l}: ${v}`),
    ...(changes.length ? ['', 'Alterações:', ...changes.map((c) => `- ${c.label}: ${c.from} → ${c.to}`)] : []),
    ...(!before && ticket.description ? ['', 'Descrição:', ticket.description] : []),
    ...(link ? ['', `Abrir no painel: ${link}`] : []),
    '',
    'Mensagem automática do painel de monitoramento. Não responda este e-mail.',
  ].join('\n');

  return {
    subject: subjects[kind],
    text,
    html: timelineHtml({ kind, ticket, actorName, link, when, events, summary }),
  };
}

// Modelo "Linha do tempo": HTML seguro para e-mail (tabelas, estilos inline, 600px, sem imagens externas).
const FONT = "'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const GREEN = { 100: '#e6f8d3', 200: '#cdefa8', 500: '#1da013', 600: '#0d8520', 700: '#056b28' };
const GRAY = { 50: '#f8faf8', 100: '#eef2ee', 400: '#9aa59a', 500: '#6b756b', 700: '#374137', 900: '#18201a' };
const STATUS_COLORS = {
  Novo: ['#e8f1fd', '#1d5fb8'],
  'Em atendimento': ['#fff4e0', '#9a5b00'],
  Aguardando: ['#f1ebfd', '#6236b8'],
  Encerrado: [GREEN[100], GREEN[700]],
};
const EYEBROWS = {
  assigned: 'Chamado atribuído a você',
  updated: 'Chamado atualizado',
  unassigned: 'Chamado transferido',
};

function initials(name) {
  const parts = String(name)
    .replace(/@.*/, '')
    .split(/[\s._-]+/)
    .filter(Boolean);
  // "Pedro Almeida" → PA; "Pedro" → PE; e-mail usa a parte antes do @.
  if (!parts.length) return '?';
  return (parts.length > 1 ? parts[0][0] + parts.at(-1)[0] : parts[0].slice(0, 2)).toUpperCase();
}

function timelineHtml({ kind, ticket, actorName, link, when, events, summary }) {
  const e = escapeHtml;
  const [statusBg, statusFg] = STATUS_COLORS[ticket.status] || [GRAY[100], GRAY[700]];
  const items = events
    .map(
      (c, i) => `<tr>
<td width="28" valign="top" style="padding:0"><table role="presentation" cellpadding="0" cellspacing="0" width="28">
<tr><td align="center" style="padding-top:3px"><div style="width:12px;height:12px;border-radius:50%;background:${GREEN[500]};border:3px solid ${GREEN[100]}"></div></td></tr>
${i < events.length - 1 ? `<tr><td align="center"><div style="width:2px;height:46px;background:${GREEN[200]}"></div></td></tr>` : ''}</table></td>
<td valign="top" style="padding:0 0 18px 10px"><div style="font-size:14px;font-weight:700;color:${GRAY[900]}">${e(c.label)}</div>
<div style="font-size:14px;color:${GRAY[700]};padding-top:3px;line-height:1.5;white-space:pre-wrap">${c.from ? `<span style="color:${GRAY[400]}">${e(c.from)}</span> &rarr; ` : ''}<strong style="color:${GREEN[700]}">${e(c.to)}</strong></div></td></tr>`,
    )
    .join('');
  const cells = summary
    .filter(([label]) => label !== 'Status')
    .map(
      ([l, v]) =>
        `<td valign="top" style="padding:10px 12px 10px 0;width:33%"><div style="font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:${GRAY[500]}">${e(l)}</div><div style="font-size:13px;font-weight:600;padding-top:2px">${e(v)}</div></td>`,
    );
  const grid = [cells.slice(0, 3), cells.slice(3)].map((row) => `<tr>${row.join('')}</tr>`).join('');
  const button = link
    ? `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:10px;background:${GREEN[600]}"><a href="${e(link)}" style="display:inline-block;padding:13px 26px;font-family:${FONT};font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px">Ver chamado completo</a></td></tr></table>`
    : '';
  const preheader = `${actorName} · ${EYEBROWS[kind]} · ${ticket.case_number}`;
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:${GRAY[100]}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${e(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${GRAY[100]}"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;font-family:${FONT};color:${GRAY[900]}">
<tr><td style="background:#ffffff;border-radius:14px;padding:30px 32px;border-top:5px solid ${GREEN[500]}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td valign="middle" width="48"><div style="width:44px;height:44px;border-radius:50%;background:${GREEN[100]};color:${GREEN[700]};font-size:17px;font-weight:700;text-align:center;line-height:44px">${e(initials(actorName))}</div></td>
<td valign="middle" style="padding-left:12px"><div style="font-size:15px;font-weight:700">${e(actorName)}</div><div style="font-size:13px;color:${GRAY[500]}">${e(EYEBROWS[kind])} · ${e(when)}</div></td></tr></table>
<div style="font-size:21px;font-weight:700;line-height:1.3;padding:22px 0 4px">${e(ticket.case_number)} — ${e(ticket.subject)}</div>
<div style="padding:6px 0 22px"><span style="display:inline-block;padding:4px 12px;border-radius:999px;background:${statusBg};color:${statusFg};font-size:12px;font-weight:600">&#9679;&nbsp;${e(ticket.status)}</span></div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${items}</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${GRAY[50]};border-radius:10px;margin-top:8px"><tr><td style="padding:6px 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${grid}</table></td></tr></table>
<div style="padding-top:24px">${button}</div>
</td></tr>
<tr><td style="padding:20px 8px 0;font-size:12px;line-height:1.6;color:${GRAY[400]};text-align:center">Mensagem automática do Painel de Monitoramento · Chamados Kartado<br>Você recebe este aviso por ser criador ou responsável pelo chamado. Não responda este e-mail.</td></tr>
</table></td></tr></table></body></html>`;
}

// Transporte SMTP a partir das variáveis de ambiente. Sem SMTP_HOST, as notificações ficam desligadas.
export function createSmtpSender(env = process.env) {
  const host = env.SMTP_HOST?.trim();
  const from = env.SMTP_FROM?.trim();
  if (!host || !from) return null;
  const port = Number(env.SMTP_PORT || 587);
  const secure = env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : port === 465;
  const user = env.SMTP_USER?.trim();
  const transport = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: user ? { user, pass: env.SMTP_PASSWORD || '' } : undefined,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
  return (message) => transport.sendMail({ from, ...message });
}

export function createTicketNotifier({
  execute,
  sendMail = createSmtpSender(),
  appOrigin = process.env.APP_PUBLIC_ORIGIN || process.env.SAML_PUBLIC_ORIGIN || '',
  log = console,
} = {}) {
  let warned = false;
  return async function notify({ before = null, after, actor }) {
    // Logs de diagnóstico: cada salvamento registra o que foi decidido e o resultado do envio.
    const tag = `[chamados-kartado] Chamado ${after.case_number || after.id} (${before ? 'edição' : 'criação'} por ${actor.email || actor.id})`;
    const plan = planNotifications({ before, after, actorId: actor.id });
    if (!plan.length) {
      log.info(
        `${tag}: nenhum e-mail a enviar (responsável=${after.responsible_id || 'não definido'}, criador=${after.created_by}; quem age não é notificado e edições sem mudança são ignoradas).`,
      );
      return [];
    }
    if (!sendMail) {
      if (!warned) log.warn('[chamados-kartado] SMTP não configurado (SMTP_HOST/SMTP_FROM); e-mails não enviados.');
      warned = true;
      return [];
    }
    log.info(`${tag}: ${plan.length} e-mail(s) planejado(s): ${plan.map((p) => `${p.kind}→${p.userId}`).join(', ')}.`);
    const users = await execute(
      'select id, email, full_name from app_users where id = any($1::uuid[]) and is_active = true',
      [plan.map((p) => p.userId)],
    );
    const byId = new Map(users.rows.map((u) => [u.id, u]));
    const actorName = actor.full_name || actor.email || 'Um administrador';
    const origin = appOrigin.replace(/\/+$/, '');
    const link = origin ? `${origin}/kartado/chamados?chamado=${encodeURIComponent(after.id)}` : '';
    const sent = [];
    for (const { userId, kind } of plan) {
      const user = byId.get(userId);
      if (!user?.email) {
        log.warn(`${tag}: destinatário ${userId} (${kind}) ignorado: usuário inativo, inexistente ou sem e-mail.`);
        continue;
      }
      const message = buildMessage({ kind, ticket: after, before, actorName, link });
      try {
        const info = await sendMail({ to: user.email, ...message });
        sent.push({ to: user.email, kind });
        log.info(
          `${tag}: e-mail ${kind} enviado a ${user.email}; servidor respondeu: ${info?.response || 'ok'} ${info?.messageId || ''}`.trim(),
        );
      } catch (error) {
        const detail = [error.code, error.responseCode].filter(Boolean).join(' ');
        log.error(
          `${tag}: falha ao enviar e-mail ${kind} a ${user.email}${detail ? ` [${detail}]` : ''}: ${error.message}`,
        );
      }
    }
    return sent;
  };
}
