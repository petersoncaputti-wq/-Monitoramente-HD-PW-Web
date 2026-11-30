// Older spreadsheets may carry an organization that a newer export left blank.
// Keep the latest version of each ticket, but fill these fields with the most
// recent non-empty value found in older imports.
const ORGANIZATION_FIELDS = ['Organizaçãodosolicitante', 'Organizaçãodobeneficiário'];
const isBlank = (value) => String(value ?? '').trim() === '';

export function consolidateTotvsImports(rows) {
  const detailed = rows.filter((row) => row.payload?.kind === 'detailed');
  if (!detailed.length) return null;
  const tickets = new Map();
  // Rows are newest first; keep the latest imported version of each ticket.
  for (const { payload } of detailed) {
    for (const ticket of payload.tickets ?? []) {
      const id = String(ticket['Caso n.º'] ?? '').trim();
      if (!id) continue;
      const latest = tickets.get(id);
      if (!latest) {
        tickets.set(id, { ...ticket });
        continue;
      }
      for (const field of ORGANIZATION_FIELDS)
        if (isBlank(latest[field]) && !isBlank(ticket[field])) latest[field] = ticket[field];
    }
  }
  return {
    id: 'consolidated',
    payload: {
      ...detailed[0].payload,
      scope: detailed.some((row) => row.payload.scope === 'all') ? 'all' : 'mentions',
      sourceCount: tickets.size,
      tickets: [...tickets.values()],
    },
  };
}

// The XLSX importer stores Abertoem as local ISO text, without a time zone.
// Preserve its calendar date rather than converting it through the server zone.
export function normalizeTotvsOpenedAt(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2})?$/.exec(value.trim());
  if (!match) return null;
  const [, year, month, day] = match;
  const iso = `${year}-${month}-${day}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

// Input is ordered by newest import first. A ticket is emitted only once, with
// the organization taken from the most recent import where it is not blank.
export function mapTotvsImports(rows) {
  const tickets = new Map();
  for (const row of rows) {
    const id = String(row.ticket_id ?? '').trim();
    if (!id) continue;
    const latest = tickets.get(id);
    if (latest) {
      if (isBlank(latest.requester_organization) && !isBlank(row.requester_organization))
        latest.requester_organization = row.requester_organization;
      continue;
    }
    tickets.set(id, {
      ticket_id: id,
      description: row.description ?? '',
      requester_organization: row.requester_organization ?? '',
      opened_at: normalizeTotvsOpenedAt(row.opened_at),
    });
  }
  return [...tickets.values()].sort(
    (a, b) => (b.opened_at ?? '').localeCompare(a.opened_at ?? '') || a.ticket_id.localeCompare(b.ticket_id),
  );
}
