import type { PackageRecord, TrackingCheckpoint } from './types.ts';
import { displayTz, formatAge, formatShortTime } from './time.ts';

/** Server-rendered dashboard: three package tables plus a small inline client script. */

/** Public 17TRACK page for a tracking number (works for any carrier). */
export function trackingUrl(trackingNumber?: string | null): string | null {
  const code = (trackingNumber ?? '').trim();
  return code ? `https://t.17track.net/en#nums=${encodeURIComponent(code)}` : null;
}

interface Column {
  header: string;
  width?: string;
  cell: (pkg: PackageRecord) => string;
}

function renderTable(items: PackageRecord[], columns: Column[], emptyMsg: string): string {
  if (items.length === 0) {
    return `<p class="empty-msg">${emptyMsg}</p>`;
  }
  const head = columns
    .map((c) => `<th${c.width ? ` style="width: ${c.width};"` : ''}>${c.header}</th>`)
    .join('');
  // data-label lets the narrow-screen CSS show each cell under its header instead of as a column
  const rows = items
    .map((pkg) => `<tr>${columns.map((c) => `<td data-label="${escapeHtml(c.header)}">${c.cell(pkg)}</td>`).join('')}</tr>`)
    .join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
}

export function escapeHtml(str?: string | null): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderTrackingCell(pkg: PackageRecord): string {
  const primary = (pkg.trackingNumber ?? '').trim();
  const orderId = (pkg.orderId ?? '').trim();

  const altCodes = (pkg.altTrackingNumbers ?? []).map((c) => c.trim()).filter(Boolean);

  if (!primary && altCodes.length === 0) {
    if (orderId) {
      return `<code class="ref-only" title="Order / Pickup Reference">#${escapeHtml(orderId)}</code>`;
    }
    return `<span class="muted">No code</span>`;
  }

  const primaryUrl = trackingUrl(primary);
  const primaryHtml = primaryUrl
    ? `<a href="${primaryUrl}" target="_blank" rel="noopener noreferrer"><code>${escapeHtml(primary)}</code></a>`
    : `<code>${escapeHtml(primary)}</code>`;

  const altHtml = altCodes
    .map((code) => {
      const url = trackingUrl(code);
      return url
        ? `<a href="${url}" target="_blank" rel="noopener noreferrer" class="alt-code"><code>${escapeHtml(code)}</code></a>`
        : `<code class="alt-code">${escapeHtml(code)}</code>`;
    })
    .join(' ');

  const orderBadge =
    orderId && orderId !== primary
      ? `<div class="order-sub">Order: <code>#${escapeHtml(orderId)}</code></div>`
      : '';

  return `
    <div class="tracking-cell">
      <div>${primaryHtml}</div>
      ${altHtml ? `<div class="alt-list">Alt: ${altHtml}</div>` : ''}
      ${orderBadge}
    </div>
  `;
}

export function renderEventCell(pkg: PackageRecord): string {
  const eventText = (pkg.lastEventText ?? '').trim();
  const location = (pkg.latestLocation ?? '').trim();

  let checkpoints: TrackingCheckpoint[] = [];
  const eventsRaw = pkg.eventsJson;
  if (eventsRaw) {
    try {
      const parsed = typeof eventsRaw === 'string' ? JSON.parse(eventsRaw) : eventsRaw;
      if (Array.isArray(parsed)) checkpoints = parsed;
    } catch {
      checkpoints = [];
    }
  }

  if (!eventText && !location && checkpoints.length === 0) {
    return `<span class="muted">-</span>`;
  }

  const headline = eventText || location;
  const metaParts: string[] = [];
  if (eventText && location && location.toLowerCase() !== eventText.toLowerCase()) {
    metaParts.push(escapeHtml(location));
  }
  const metaHtml =
    metaParts.length > 0 ? `<div class="event-meta">${metaParts.join(' &middot; ')}</div>` : '';

  if (checkpoints.length > 1) {
    const listItems = checkpoints
      .map((cp) => {
        const cpTime = formatShortTime(cp.timeIso);
        const cpLoc = cp.location ? ` [${escapeHtml(cp.location)}]` : '';
        return `<li><span class="cp-time">${escapeHtml(cpTime)}</span>${cpLoc} ${escapeHtml(cp.description)}</li>`;
      })
      .join('');

    return `
      <details class="event-details">
        <summary>
          <span class="event-headline">${escapeHtml(headline)}</span>
          ${metaHtml}
        </summary>
        <ul class="event-timeline">${listItems}</ul>
      </details>
    `;
  }

  return `
    <div class="event-cell">
      <div class="event-headline">${escapeHtml(headline)}</div>
      ${metaHtml}
    </div>
  `;
}

/** Sign-in form for DASHBOARD_PASSWORD; same plain look as the dashboard. */
export function renderLoginHtml(error = ''): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Sign in · Package Tracker</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; margin: 20px; line-height: 1.4; color: #111; background: #fff; }
      form { max-width: 320px; margin: 15vh auto 0; display: flex; flex-direction: column; gap: 10px; }
      h1 { margin: 0 0 6px 0; font-size: 1.4rem; }
      input, button { font: inherit; font-size: 1rem; padding: 8px 10px; border: 1px solid #777; border-radius: 2px; }
      button { background: #eee; cursor: pointer; }
      .error { color: #b91c1c; margin: 0; }
      @media (prefers-color-scheme: dark) {
        body { background: #121212; color: #e0e0e0; }
        input, button { background: #262626; color: #eee; border-color: #555; }
        .error { color: #fca5a5; }
      }
    </style>
  </head>
  <body>
    <form method="post" action="/login">
      <h1>Package Tracker</h1>
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
      <input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus>
      <button type="submit">Sign in</button>
    </form>
  </body>
</html>`;
}

export interface DashboardOptions {
  /** A password is configured, so the header offers "Sign out". */
  canSignOut?: boolean;
}

export function renderDashboardHtml(
  packages: PackageRecord[],
  isGmailConnected: boolean,
  options: DashboardOptions = {}
): string {
  // Hidden rows keep syncing and stay in the database; they just leave the three main tables
  const hidden = packages.filter((p) => p.isHidden);
  const visible = packages.filter((p) => !p.isHidden);
  const active = visible.filter((p) => p.status !== 'delivered' && !p.isMisc);
  const misc = visible.filter((p) => p.status !== 'delivered' && p.isMisc);
  const delivered = visible.filter((p) => p.status === 'delivered');

  const formatStatus = (s: string) => {
    switch (s) {
      case 'out_for_delivery':
        return '<span class="status-out_for_delivery">OUT FOR DELIVERY</span>';
      case 'shipped':
        return '<span class="status-shipped">SHIPPED</span>';
      case 'delivered':
        return '<span class="status-delivered">DELIVERED</span>';
      case 'exception':
        return '<span class="status-exception">EXCEPTION</span>';
      default:
        return `<span class="status-ordered">${(s || 'ORDERED').toUpperCase()}</span>`;
    }
  };

  // For Misc orders there is no carrier data at all: updated_at_iso is the email (or a manual edit)
  const updatedCell = (pkg: PackageRecord) =>
    `<span class="meta-text">${pkg.updatedAtIso ? escapeHtml(formatShortTime(pkg.updatedAtIso)) : '—'}</span>`;

  /**
   * Every timestamp on its own labelled line. The old single "Updated" column held
   * MAX(carrier event time, email received time), so a new email made a parcel look freshly
   * tracked and a quiet sync looked like no sync at all, with no way to tell them apart.
   */
  const timeLine = (label: string, value: string, title: string, muted = false) =>
    `<div class="time-line" title="${escapeHtml(title)}"><span class="time-label">${label}</span>` +
    `<span${muted ? ' class="muted"' : ''}>${escapeHtml(value)}</span></div>`;

  /** updated_at_iso above the carrier event time means something other than the carrier moved it. */
  const emailTouch = (pkg: PackageRecord) =>
    pkg.updatedAtIso && pkg.updatedAtIso > (pkg.lastEventTimeIso ?? '') ? pkg.updatedAtIso : null;

  const timesCell = (pkg: PackageRecord) => {
    const lines: string[] = [];
    const event = formatShortTime(pkg.lastEventTimeIso);
    if (event) lines.push(timeLine('event', event, "When the carrier's latest event happened"));
    const checked = pkg.carrierCheckedAtIso;
    lines.push(
      checked
        ? timeLine('checked', formatAge(checked), `17TRACK last queried the carrier at ${formatShortTime(checked)}`)
        : timeLine('checked', 'not yet', 'Filled in on the next 17TRACK sync', true)
    );
    const touched = emailTouch(pkg);
    if (touched) {
      lines.push(timeLine('email', formatShortTime(touched), 'Last email or manual edit that touched this row'));
    }
    return `<div class="times-cell">${lines.join('')}</div>`;
  };

  /** Delivered codes are archived at 17TRACK and never queried again, so "checked" is meaningless. */
  const deliveredTimesCell = (pkg: PackageRecord) => {
    const lines: string[] = [];
    const event = formatShortTime(pkg.lastEventTimeIso);
    if (event) lines.push(timeLine('event', event, "When the carrier's latest event happened"));
    if (pkg.updatedAtIso) {
      lines.push(timeLine('updated', formatShortTime(pkg.updatedAtIso), 'When this row last changed'));
    }
    return `<div class="times-cell">${lines.join('')}</div>`;
  };
  const button = (pkg: PackageRecord, label: string, handler: string, cls = '', title = '') =>
    `<button class="action-btn ${cls}" data-id="${pkg.id}" data-name="${escapeHtml(pkg.merchant || 'Package')}" ` +
    `data-tracking="${escapeHtml(pkg.trackingNumber || '')}" onclick="${handler}(this)"${title ? ` title="${title}"` : ''}>${label}</button>`;

  const trackedColumns: Column[] = [
    { header: 'Status', width: '130px', cell: (p) => formatStatus(p.status) },
    { header: 'Merchant', cell: (p) => `<strong>${escapeHtml(p.merchant || 'Unknown')}</strong>` },
    { header: 'Items', cell: (p) => escapeHtml(p.itemSummary || 'Package Shipment') },
    { header: 'Carrier', cell: (p) => (p.carrier ? escapeHtml(p.carrier) : '<span class="meta-text">—</span>') },
    { header: 'Tracking / Reference', cell: renderTrackingCell },
    { header: 'Location / Event', cell: renderEventCell },
    { header: 'Times', width: '165px', cell: timesCell },
    {
      header: 'Actions',
      width: '100px',
      cell: (p) => `
        <div class="actions">
          ${p.status === 'delivered' ? button(p, '↩ Revert', 'revertStatus', 'btn-revert') : button(p, 'Mark Delivered', 'markDelivered')}
          ${p.orderId ? '' : button(p, 'Set order #', 'promptSetOrder', 'btn-sec', 'Link to an order; merges rows of the same order')}
          ${p.status === 'delivered' ? '' : button(p, '→ Manual', 'moveToManual', 'btn-sec', 'Move to Manual orders; carrier sync will not move it back')}
          ${button(p, '⊘ Hide', 'hideRow', 'btn-sec', 'Hide from the dashboard; it keeps syncing and can be unhidden')}
        </div>`,
    },
  ];

  // A delivered package is archived at 17TRACK and never queried again, so "Last checked" would
  // read "not yet known" forever. Show when the row last changed instead.
  const deliveredColumns: Column[] = trackedColumns.map((col) =>
    col.header === 'Times' ? { ...col, cell: deliveredTimesCell } : col
  );

  const miscColumns: Column[] = [
    { header: 'Status', width: '120px', cell: (p) => formatStatus(p.status) },
    { header: 'Merchant', cell: (p) => `<strong>${escapeHtml(p.merchant || 'Unknown')}</strong>` },
    { header: 'Items', cell: (p) => escapeHtml(p.itemSummary || 'Order') },
    {
      header: 'Description / Email Update',
      cell: (p) => `<div class="event-headline misc-note">${escapeHtml(p.lastEventText || p.itemSummary || '—')}</div>`,
    },
    // A package moved to Manual by hand still has its tracking number: render it the same way as
    // an active row (link, alternates, order ID) instead of collapsing the row to its order ID
    { header: 'Tracking / Reference', cell: renderTrackingCell },
    { header: 'Email update', width: '130px', cell: updatedCell },
    {
      header: 'Actions',
      width: '140px',
      cell: (p) => `
        <div class="actions">
          ${button(p, 'Delivered', 'markDelivered')}
          ${
            // Setting a code is always available: on a codeless order it starts tracking, on one
            // that already has a code it replaces it (the old code is kept as an alternate).
            p.trackingNumber
              ? button(p, '↻ Code', 'promptAddTracking', 'btn-sec', 'Replace the tracking code. The current one is kept as an alternate, and the order moves back to Active')
              : button(p, '+ Track', 'promptAddTracking', 'btn-sec', 'Assign a carrier tracking code; this moves the order to Active')
          }
          ${
            p.trackingNumber
              ? button(p, '→ Active', 'moveToActive', 'btn-sec', 'Move back to Active shipments, keeping this code')
              : ''
          }
          ${p.orderId ? '' : button(p, 'Set order #', 'promptSetOrder', 'btn-sec', 'Link to an order; merges rows of the same order')}
          ${button(p, '⊘ Hide', 'hideRow', 'btn-sec', 'Hide from the dashboard; it keeps syncing and can be unhidden')}
          ${button(p, '✕', 'deleteOrder', 'btn-del', 'Delete order')}
        </div>`,
    },
  ];

  return `
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Package Tracker</title>
        <style>
          body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
            margin: 20px;
            line-height: 1.4;
            color: #111;
            background: #fff;
          }
          @media (prefers-color-scheme: dark) {
            body { background: #121212; color: #e0e0e0; }
            table, th, td { border-color: #3b3b3b !important; }
            th { background: #1f1f1f !important; color: #fff !important; }
            tr:nth-child(even) { background: #181818 !important; }
            a { color: #66b2ff !important; }
            .meta-text { color: #888 !important; }
            button { background: #262626; color: #eee; border-color: #555; }
            hr { border-color: #333; }
            .summary-box { background: #1a1a1a; border-color: #333 !important; }
            .alt-list, .order-sub { color: #aaa !important; }
            .muted { color: #777 !important; }
            .ref-only { color: #66b2ff !important; }
            .event-meta { color: #aaa !important; }
            .times-cell { color: #aaa !important; }
            .time-label { color: #777 !important; }
            .event-timeline { color: #bbb !important; }
            .cp-time { color: #777 !important; }
          }
          code {
            font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", Menlo, monospace;
            font-size: 0.85rem;
          }
          .tracking-cell { line-height: 1.35; }
          .alt-list { font-size: 0.8em; color: #555; margin-top: 2px; }
          .alt-code { margin-left: 2px; }
          .order-sub { font-size: 0.8em; color: #555; margin-top: 2px; }
          .muted { color: #888; font-style: italic; font-size: 0.85rem; }
          .ref-only { font-weight: 600; color: #0055aa; }
          .misc-note { color: #1d4ed8; }
          .actions { display: flex; gap: 4px; flex-wrap: nowrap; }
          .event-cell { line-height: 1.35; }
          .event-headline { font-weight: 500; font-size: 0.85rem; }
          .event-meta { font-size: 0.78rem; color: #555; margin-top: 2px; }
          .times-cell { font-size: 0.78rem; color: #555; line-height: 1.5; white-space: nowrap; }
          .hidden-box > summary { cursor: pointer; font-size: 1.1rem; font-weight: 600; margin-bottom: 4px; }
          .time-label { display: inline-block; min-width: 54px; color: #999; }
          .event-details { cursor: pointer; }
          .event-details summary { list-style: none; outline: none; }
          .event-details summary::-webkit-details-marker { display: none; }
          .event-details summary .event-headline::before { content: '▸ '; color: #888; font-size: 0.8em; }
          .event-details[open] summary .event-headline::before { content: '▾ '; }
          .event-timeline { margin: 6px 0 0 0; padding-left: 14px; font-size: 0.78rem; color: #555; list-style-type: circle; }
          .event-timeline li { margin-bottom: 3px; }
          .cp-time { color: #888; margin-right: 4px; font-variant-numeric: tabular-nums; }
          header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 8px;
          }
          h1 { margin: 0; font-size: 1.4rem; font-weight: bold; }
          h2 { margin: 20px 0 8px 0; font-size: 1.05rem; font-weight: bold; }
          hr { border: 0; border-top: 1px solid #ccc; margin: 12px 0 16px 0; }
          .summary-box {
            font-size: 0.85rem;
            color: #555;
            margin-bottom: 16px;
          }
          table {
            width: 100%;
            border-collapse: collapse;
            border: 1px solid #bbb;
            font-size: 0.875rem;
            margin-bottom: 24px;
          }
          th, td {
            border: 1px solid #ccc;
            padding: 6px 9px;
            text-align: left;
            vertical-align: middle;
          }
          th {
            background: #f2f2f2;
            font-weight: 600;
          }
          tr:nth-child(even) {
            background: #fcfcfc;
          }
          .mono {
            font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", Menlo, monospace;
            font-size: 0.85rem;
          }
          a {
            color: #0055aa;
            text-decoration: underline;
          }
          a:hover {
            color: #003366;
          }
          .status-ordered { color: #b45309; font-weight: bold; }
          .status-shipped { color: #1d4ed8; font-weight: bold; }
          .status-out_for_delivery { color: #7e22ce; font-weight: bold; }
          .status-delivered { color: #15803d; font-weight: bold; }
          .status-exception { color: #b91c1c; font-weight: bold; }
          .meta-text { color: #666; font-size: 0.8rem; }
          .empty-msg { font-style: italic; color: #666; margin: 8px 0 20px 0; }
          button {
            font-family: inherit;
            font-size: 0.85rem;
            padding: 4px 12px;
            cursor: pointer;
            border: 1px solid #777;
            background: #eee;
            border-radius: 2px;
          }
          button:hover { background: #e0e0e0; }
          button:active { background: #ccc; }
          button:disabled { opacity: 0.5; cursor: default; }
          .action-btn {
            font-size: 11px;
            padding: 2px 7px;
            border: 1px solid #999;
            background: #f7f7f7;
            cursor: pointer;
            border-radius: 2px;
            white-space: nowrap;
          }
          .action-btn:hover { background: #e8e8e8; }
          .btn-revert {
            border-color: #d97706;
            color: #b45309;
            background: #fffbeb;
          }
          .btn-revert:hover {
            background: #fef3c7;
          }
          .btn-sec {
            border-color: #2563eb;
            color: #1d4ed8;
            background: #eff6ff;
          }
          .btn-sec:hover { background: #dbeafe; }
          .btn-del {
            border-color: #dc2626;
            color: #b91c1c;
            background: #fef2f2;
          }
          .btn-del:hover { background: #fee2e2; }
          @media (prefers-color-scheme: dark) {
            .action-btn {
              background: #262626;
              border-color: #555;
              color: #eee;
            }
            .action-btn:hover { background: #383838; }
            .btn-revert {
              border-color: #f59e0b;
              color: #fbbf24;
              background: #2a2215;
            }
            .btn-revert:hover {
              background: #3d301b;
            }
            .btn-sec {
              border-color: #3b82f6;
              color: #93c5fd;
              background: #1e293b;
            }
            .btn-sec:hover { background: #334155; }
            .btn-del {
              border-color: #ef4444;
              color: #fca5a5;
              background: #3b1d1d;
            }
            .btn-del:hover { background: #4f1d1d; }
          }

          /* Phones: each row becomes a stacked block (Status + Merchant on top, then each cell under
             its header label, actions last), so nothing ever scrolls sideways. */
          @media (max-width: 720px) {
            body { margin: 12px; }
            header { flex-wrap: wrap; gap: 8px; }
            header > div:last-child { flex-wrap: wrap; }
            table, tbody, tr, td { display: block; }
            table { border: 0; margin-bottom: 16px; }
            thead { display: none; }
            tr { border: 1px solid #ccc; padding: 6px 10px; margin-bottom: 10px; }
            td { border: 0 !important; padding: 3px 0; overflow-wrap: anywhere; }
            td::before {
              content: attr(data-label);
              display: block;
              font-size: 0.72rem;
              color: #777;
            }
            td:first-child, td:nth-child(2) { display: inline-block; padding-bottom: 4px; }
            td:nth-child(2) { margin-left: 8px; }
            td:first-child::before, td:nth-child(2)::before, td:last-child::before { content: none; }
            td:last-child { padding-top: 6px; }
            .times-cell { white-space: normal; }
            .actions { flex-wrap: wrap; gap: 6px; }
            .action-btn { font-size: 13px; padding: 7px 12px; min-height: 36px; }
            button { min-height: 36px; }
          }
          @media (max-width: 720px) and (prefers-color-scheme: dark) {
            tr { border-color: #3b3b3b; }
            td::before { color: #888; }
          }
        </style>
      </head>
      <body>
        <header>
          <div>
            <h1>Package Tracker</h1>
          </div>
          <div style="display: flex; gap: 8px; align-items: center;">
            ${isGmailConnected
              ? '<span style="color: #2e7d32; font-size: 0.85em; font-weight: 600; padding: 4px 8px; background: rgba(46, 125, 50, 0.1); border-radius: 4px;">✔ Gmail Connected</span>'
              : '<a href="/auth/google" class="action-btn" style="background: #1a73e8; color: white; text-decoration: none; font-weight: 500; font-size: 0.85em; padding: 6px 12px; border-radius: 4px; display: inline-flex; align-items: center;">🔗 Connect Gmail</a>'}
            <button id="sync-17track-btn" class="action-btn" onclick="trigger17TrackSync(this)" style="font-weight: 500;">↗ 17TRACK Sync</button>
            <button id="sync-btn" onclick="triggerSync(this)">↻ Sync Now</button>
            ${options.canSignOut
              ? '<form method="post" action="/logout" id="logout-form" style="margin: 0;"><button type="submit" class="action-btn">Sign out</button></form>'
              : ''}
          </div>
        </header>

        <div class="summary-box">
          Tracking <strong>${packages.length}</strong> packages (${active.length} active, ${misc.length} misc, ${delivered.length} delivered).
          Auto-sync runs every 30 minutes; it can only show what 17TRACK already has, and 17TRACK
          re-queries carriers on its own schedule (the <strong>checked</strong> time).
          Times in ${escapeHtml(displayTz())}.
        </div>

        <hr>

        <section>
          <h2>Active Shipments (${active.length})</h2>
          ${renderTable(active, trackedColumns, 'No active shipments currently in transit.')}
        </section>

        <section>
          <h2>Misc / Manual Orders (${misc.length})</h2>
          <p class="meta-text" style="margin-top: -6px; margin-bottom: 10px;">Untracked orders, pickup codes, or items unsupported by 17TRACK. Descriptions update from email; status is manual.</p>
          ${renderTable(misc, miscColumns, 'No miscellaneous or untracked orders.')}
        </section>

        <section>
          <h2>Delivered (${delivered.length})</h2>
          ${renderTable(delivered, deliveredColumns, 'No delivered shipments recorded yet.')}
        </section>

        ${
          hidden.length > 0
            ? `<section>
          <details class="hidden-box">
            <summary>Hidden (${hidden.length})</summary>
            <p class="meta-text">Still synced and still in the database, just kept off the tables above.</p>
            ${renderTable(
              hidden,
              [
                { header: 'Status', width: '120px', cell: (p) => formatStatus(p.status) },
                { header: 'Merchant', cell: (p) => `<strong>${escapeHtml(p.merchant || 'Unknown')}</strong>` },
                { header: 'Items', cell: (p) => escapeHtml(p.itemSummary || 'Package Shipment') },
                { header: 'Tracking / Reference', cell: renderTrackingCell },
                { header: 'Location / Event', cell: renderEventCell },
                { header: 'Times', width: '165px', cell: timesCell },
                {
                  header: 'Actions',
                  width: '100px',
                  cell: (p) => `<div class="actions">${button(p, '↺ Unhide', 'unhideRow', 'btn-sec', 'Show on the dashboard again')}</div>`,
                },
              ],
              'Nothing hidden.'
            )}
          </details>
        </section>`
            : ''
        }

        <script>
          async function trigger17TrackSync(btn) {
            btn.disabled = true;
            const original = btn.textContent;
            btn.textContent = 'Syncing 17TRACK...';
            try {
              const res = await fetch('/api/sync-17track', { method: 'POST' });
              const data = await res.json();
              if (res.ok && data.success) {
                alert('17TRACK Sync complete! Registered: ' + data.registered + ', Remarks: ' + data.remarksUpdated + ', Archived: ' + data.archived);
                window.location.reload();
              } else {
                alert('17TRACK Sync failed: ' + (data.error || 'Unknown error'));
              }
            } catch (err) {
              alert('17TRACK Sync error: ' + err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = original;
            }
          }

          async function triggerSync(btn) {
            btn.disabled = true;
            btn.textContent = 'Syncing...';
            try {
              const res = await fetch('/api/sync', { method: 'POST' });
              if (res.ok) {
                window.location.reload();
              } else {
                alert('Sync failed: ' + (await res.text()));
              }
            } catch (err) {
              alert('Sync error: ' + err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = '↻ Sync Now';
            }
          }

          async function updateStatus(id, status) {
            try {
              const res = await fetch('/api/packages/' + id + '/status', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status }),
              });
              if (res.ok) {
                window.location.reload();
              } else {
                alert('Failed to update package: ' + (await res.text()));
              }
            } catch (err) {
              alert('Error: ' + err.message);
            }
          }

          async function markDelivered(btn) {
            const id = btn.getAttribute('data-id');
            const name = btn.getAttribute('data-name') || 'Package';
            if (!confirm('Mark "' + name + '" (#' + id + ') as Delivered?')) return;
            await updateStatus(id, 'delivered');
          }

          async function revertStatus(btn) {
            const id = btn.getAttribute('data-id');
            const name = btn.getAttribute('data-name') || 'Package';
            const choice = prompt(
              'Revert "' + name + '" (#' + id + ') to status:\\n1 = shipped (default)\\n2 = out_for_delivery\\n3 = ordered',
              'shipped'
            );
            if (choice === null) return;
            let status = choice.trim().toLowerCase();
            if (status === '1') status = 'shipped';
            else if (status === '2') status = 'out_for_delivery';
            else if (status === '3') status = 'ordered';

            const valid = ['shipped', 'out_for_delivery', 'ordered'];
            if (!valid.includes(status)) {
              alert('Invalid status. Please enter shipped, out_for_delivery, or ordered.');
              return;
            }
            await updateStatus(id, status);
          }

          async function promptAddTracking(btn) {
            const id = btn.getAttribute('data-id');
            const current = btn.getAttribute('data-tracking') || '';
            const code = prompt(
              current
                ? 'Replace tracking number for this order.\\n\\nCurrent: ' + current + '\\nIt is kept as an alternate, and the order moves back to Active.'
                : 'Enter carrier tracking number for this order.\\n\\nThis moves the order to Active.',
              current
            );
            if (!code || !code.trim()) return;
            try {
              const res = await fetch('/api/packages/' + id + '/tracking', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ trackingNumber: code.trim() }),
              });
              if (res.ok) {
                window.location.reload();
              } else {
                const data = await res.json().catch(() => ({}));
                alert('Failed to add tracking: ' + (data.error || 'Unknown error'));
              }
            } catch (err) {
              alert('Error: ' + err.message);
            }
          }

          async function promptSetOrder(btn) {
            const id = btn.getAttribute('data-id');
            const orderId = prompt('Order number (rows with the same order are merged into one):');
            if (!orderId || !orderId.trim()) return;
            try {
              const res = await fetch('/api/packages/' + id + '/order', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ orderId: orderId.trim() }),
              });
              if (res.ok) {
                window.location.reload();
              } else {
                const data = await res.json().catch(() => ({}));
                alert('Failed to set order: ' + (data.error || 'Unknown error'));
              }
            } catch (err) {
              alert('Error: ' + err.message);
            }
          }

          async function postAction(btn, path, body, failure) {
            const id = btn.getAttribute('data-id');
            btn.disabled = true;
            try {
              const res = await fetch('/api/packages/' + id + path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              });
              if (res.ok) {
                window.location.reload();
              } else {
                alert(failure + ': ' + (await res.text()));
                btn.disabled = false;
              }
            } catch (err) {
              alert(failure + ': ' + err.message);
              btn.disabled = false;
            }
          }

          async function moveToManual(btn) {
            const name = btn.getAttribute('data-name') || 'Package';
            if (!confirm('Move "' + name + '" to Manual orders?\\n\\nIts status becomes manual and carrier sync will not move it back to Active.')) return;
            await postAction(btn, '/misc', { isMisc: true }, 'Failed to move to Manual');
          }

          async function moveToActive(btn) {
            await postAction(btn, '/misc', { isMisc: false }, 'Failed to move to Active');
          }

          async function hideRow(btn) {
            await postAction(btn, '/hidden', { hidden: true }, 'Failed to hide');
          }

          async function unhideRow(btn) {
            await postAction(btn, '/hidden', { hidden: false }, 'Failed to unhide');
          }

          async function deleteOrder(btn) {
            const id = btn.getAttribute('data-id');
            if (!confirm('Are you sure you want to delete order #' + id + '?')) return;
            try {
              const res = await fetch('/api/packages/' + id, { method: 'DELETE' });
              if (res.ok) {
                window.location.reload();
              } else {
                alert('Failed to delete order: ' + (await res.text()));
              }
            } catch (err) {
              alert('Error: ' + err.message);
            }
          }
        </script>
      </body>
    </html>
  `;
}
