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
    <link rel="stylesheet" href="/style.css">
  </head>
  <body>
    <form class="login" method="post" action="/login">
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
  // The installed app may show this page again from its offline cache; app.js compares this
  // time with the clock to tell a cached copy from a fresh one.
  const renderedAtIso = new Date().toISOString();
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
        <link rel="manifest" href="/manifest.webmanifest">
        <link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
        <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
        <meta name="theme-color" content="#121212" media="(prefers-color-scheme: dark)">
        <script src="/app.js" defer></script>
        <link rel="stylesheet" href="/style.css">
      </head>
      <body data-rendered-at="${renderedAtIso}">
        <div id="stale-banner" class="stale-banner" hidden>
          Offline or server waking up: showing data from ${escapeHtml(formatShortTime(renderedAtIso))}.
          <button type="button" class="action-btn" onclick="window.location.reload()">Reload</button>
        </div>
        <header>
          <div>
            <h1><span class="wide-only">Package Tracker</span><span class="narrow-only">Packages</span></h1>
          </div>
          <div class="header-actions">
            ${isGmailConnected
              ? '<span class="gmail-ok" style="color: #2e7d32; font-size: 0.85em; font-weight: 600; padding: 4px 8px; background: rgba(46, 125, 50, 0.1); border-radius: 4px;">✔ Gmail Connected</span>'
              : '<a href="/auth/google" class="action-btn" style="background: #1a73e8; color: white; text-decoration: none; font-weight: 500; font-size: 0.85em; padding: 6px 12px; border-radius: 4px; display: inline-flex; align-items: center;">🔗 Connect Gmail</a>'}
            <button id="install-btn" class="action-btn btn-sec" onclick="installApp(this)" hidden>⤓ Install app</button>
            <button id="sync-17track-btn" class="action-btn" onclick="trigger17TrackSync(this)" style="font-weight: 500;">↗ 17TRACK<span class="wide-only"> Sync</span></button>
            <button id="sync-btn" class="action-btn" onclick="triggerSync(this)" style="font-weight: 500;">↻ Sync<span class="wide-only"> Now</span></button>
            ${options.canSignOut
              ? '<form method="post" action="/logout" id="logout-form" style="margin: 0;"><button type="submit" class="action-btn">Sign out</button></form>'
              : ''}
          </div>
        </header>

        <div class="summary-box">
          Tracking <strong>${packages.length}</strong> packages (${active.length} active, ${misc.length} misc, ${delivered.length} delivered).
          <span class="wide-only">Auto-sync runs every 30 minutes; it can only show what 17TRACK already has, and 17TRACK
          re-queries carriers on its own schedule (the <strong>checked</strong> time).
          Times in ${escapeHtml(displayTz())}.</span>
        </div>

        <hr>

        <section>
          <h2>Active Shipments (${active.length})</h2>
          ${renderTable(active, trackedColumns, 'No active shipments currently in transit.')}
        </section>

        <section>
          <h2>Misc / Manual Orders (${misc.length})</h2>
          <p class="meta-text wide-only" style="margin-top: -6px; margin-bottom: 10px;">Untracked orders, pickup codes, or items unsupported by 17TRACK. Descriptions update from email; status is manual.</p>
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

      </body>
    </html>
  `;
}
