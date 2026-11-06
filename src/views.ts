import type { PackageEmail, PackageRecord, PackageStatus, TrackingCheckpoint } from './types.ts';
import { displayTz, formatAge, formatShortTime } from './time.ts';

/** Server-rendered dashboard: three package tables plus a small inline client script. */

/** Public 17TRACK page for a tracking number (works for any carrier). */
export function trackingUrl(trackingNumber?: string | null): string | null {
  const code = (trackingNumber ?? '').trim();
  return code ? `https://t.17track.net/en#nums=${encodeURIComponent(code)}` : null;
}

/** Gmail web links; the tracker's Gmail is the browser's default (first) Google account. */
const GMAIL_URL = 'https://mail.google.com/mail/u/0/';

/** A Gmail search for any of these codes or order IDs, or null when there is nothing to search for. */
export function gmailSearchUrl(terms: Array<string | null | undefined>): string | null {
  const unique = [...new Set(terms.map((t) => (t ?? '').trim().replace(/"/g, '')).filter(Boolean))];
  return unique.length > 0 ? `${GMAIL_URL}#search/${encodeURIComponent(unique.map((t) => `"${t}"`).join(' OR '))}` : null;
}

/**
 * Items-cell footer: the emails behind a package, newest first, each opening its Gmail
 * conversation, plus a Gmail search that also finds emails the app never linked.
 */
function renderEmails(emails: PackageEmail[], searchUrl: string | null): string {
  const search = searchUrl
    ? `<a href="${escapeHtml(searchUrl)}" target="_blank" rel="noopener noreferrer">Search Gmail ↗</a>`
    : '';
  if (emails.length === 0) return search ? `<div class="emails">✉ ${search}</div>` : '';
  const items = emails
    .map((e) => {
      const url = `${GMAIL_URL}#all/${encodeURIComponent(e.threadId)}`;
      const label = `${formatShortTime(e.receivedAtIso)} · ${e.subject || '(no subject)'}`;
      return `<li><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(e.sender)}">${escapeHtml(label)}</a></li>`;
    })
    .join('');
  const count = `${emails.length} email${emails.length === 1 ? '' : 's'}`;
  return `<details class="emails"><summary>✉ ${count}</summary><ul>${items}${search ? `<li>${search}</li>` : ''}</ul></details>`;
}

interface Column {
  header: string;
  width?: string;
  cell: (pkg: PackageRecord) => string;
  /** The cell on a linked code's sub-row (desktop only); empty when not set. */
  sub?: (linked: PackageRecord) => string;
}

/**
 * One <tbody> per package: its row, then a sub-row per linked code. The phone layout hides the
 * sub-rows and shows the linked codes inside the tracking cell instead.
 */
function renderTable(
  items: PackageRecord[],
  columns: Column[],
  emptyMsg: string,
  linkedOf: (pkg: PackageRecord) => PackageRecord[] = () => []
): string {
  if (items.length === 0) {
    return `<p class="empty-msg">${emptyMsg}</p>`;
  }
  const head = columns
    .map((c) => `<th${c.width ? ` style="width: ${c.width};"` : ''}>${c.header}</th>`)
    .join('');
  // data-label lets the narrow-screen CSS show each cell under its header instead of as a column
  const cells = (pkg: PackageRecord, cell: (c: Column) => string) =>
    columns.map((c) => `<td data-label="${escapeHtml(c.header)}">${cell(c)}</td>`).join('');
  const groups = items
    .map((pkg) => {
      const subRows = linkedOf(pkg).map((linked) => `<tr class="sub-row">${cells(linked, (c) => c.sub?.(linked) ?? '')}</tr>`);
      return `<tbody><tr>${cells(pkg, (c) => c.cell(pkg))}</tr>${subRows.join('')}</tbody>`;
    })
    .join('');
  return `<table><thead><tr>${head}</tr></thead>${groups}</table>`;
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

function codeLink(code: string, cls = ''): string {
  const url = trackingUrl(code);
  return url
    ? `<a href="${url}" target="_blank" rel="noopener noreferrer"${cls ? ` class="${cls}"` : ''}><code>${escapeHtml(code)}</code></a>`
    : `<code${cls ? ` class="${cls}"` : ''}>${escapeHtml(code)}</code>`;
}

/** Phone layout: a linked code as two short lines under the package's own code. */
function renderLinkedLine(linked: PackageRecord): string {
  const carrier = linked.carrier ? ` · ${escapeHtml(linked.carrier)}` : '';
  const event = [linked.lastEventText || linked.latestLocation, formatAge(linked.lastEventTimeIso)].filter(Boolean).join(' · ');
  return (
    `<div class="linked-leg narrow-only">↳ ${codeLink((linked.trackingNumber ?? '').trim())}${carrier}` +
    `${event ? `<div class="linked-event">${escapeHtml(event)}</div>` : ''}</div>`
  );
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

  const primaryHtml = codeLink(primary);
  const altHtml = altCodes.map((code) => codeLink(code, 'alt-code')).join(' ');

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
  try {
    const parsed = JSON.parse(pkg.eventsJson || '[]');
    if (Array.isArray(parsed)) checkpoints = parsed;
  } catch {
    // Malformed history: show the latest event only
  }

  if (!eventText && !location && checkpoints.length === 0) {
    return `<span class="muted">-</span>`;
  }

  const headline = eventText || location;
  const showLocation = eventText && location && location.toLowerCase() !== eventText.toLowerCase();
  const metaHtml = showLocation ? `<div class="event-meta">${escapeHtml(location)}</div>` : '';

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
  /** Emails behind each package (by package id), newest first. */
  emails?: Map<number, PackageEmail[]>;
}

export function renderDashboardHtml(
  packages: PackageRecord[],
  isGmailConnected: boolean,
  options: DashboardOptions = {}
): string {
  // The installed app may show this page again from its offline cache; app.js compares this
  // time with the clock to tell a cached copy from a fresh one.
  const renderedAtIso = new Date().toISOString();
  // A linked code ("Same parcel as…") is shown under its package, never as a package of its own
  const ids = new Set(packages.map((p) => p.id));
  const isLinked = (p: PackageRecord) => Boolean(p.parentId && ids.has(p.parentId));
  const linkedOf = (p: PackageRecord) => packages.filter((c) => isLinked(c) && c.parentId === p.id);
  const topLevel = packages.filter((p) => !isLinked(p));
  // Hidden rows keep syncing and stay in the database; they just leave the three main tables
  const hidden = topLevel.filter((p) => p.isHidden);
  const visible = topLevel.filter((p) => !p.isHidden);
  const active = visible.filter((p) => p.status !== 'delivered' && !p.isMisc);
  const misc = visible.filter((p) => p.status !== 'delivered' && p.isMisc);
  const delivered = visible.filter((p) => p.status === 'delivered');

  const statusBadge = (s: PackageStatus) => `<span class="status status-${s}">${s.replace(/_/g, ' ').toUpperCase()}</span>`;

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

  const eventLine = (pkg: PackageRecord) => {
    const event = formatShortTime(pkg.lastEventTimeIso);
    return event ? timeLine('event', event, "When the carrier's latest event happened") : '';
  };

  const timesCell = (pkg: PackageRecord) => {
    const checked = pkg.carrierCheckedAtIso;
    const touched = emailTouch(pkg);
    return (
      `<div class="times-cell">${eventLine(pkg)}` +
      (checked
        ? timeLine('checked', formatAge(checked), `17TRACK last queried the carrier at ${formatShortTime(checked)}`)
        : timeLine('checked', 'not yet', 'Filled in on the next 17TRACK sync', true)) +
      (touched ? timeLine('email', formatShortTime(touched), 'Last email or manual edit that touched this row') : '') +
      `</div>`
    );
  };

  /** Delivered codes are archived at 17TRACK and never queried again, so "checked" is meaningless. */
  const deliveredTimesCell = (pkg: PackageRecord) =>
    `<div class="times-cell">${eventLine(pkg)}` +
    (pkg.updatedAtIso ? timeLine('updated', formatShortTime(pkg.updatedAtIso), 'When this row last changed') : '') +
    `</div>`;
  const button = (pkg: PackageRecord, label: string, handler: string, cls = '', title = '') =>
    `<button class="action-btn ${cls}" data-id="${pkg.id}" data-name="${escapeHtml(pkg.merchant || 'Package')}" ` +
    `data-tracking="${escapeHtml(pkg.trackingNumber || '')}" onclick="${handler}(this)"${title ? ` title="${title}"` : ''}>${label}</button>`;

  const statusColumn = (width: string): Column => ({
    header: 'Status',
    width,
    cell: (p) => statusBadge(p.status),
    sub: (c) => `<span class="sub-mark">↳</span> ${statusBadge(c.status)}`,
  });
  const merchantColumn: Column = { header: 'Merchant', cell: (p) => `<strong>${escapeHtml(p.merchant || 'Unknown')}</strong>` };
  // A package's emails and searchable codes include those of its linked codes
  const emailsOf = (p: PackageRecord) =>
    [p, ...linkedOf(p)]
      .flatMap((r) => options.emails?.get(r.id!) ?? [])
      .sort((a, b) => b.receivedAtIso.localeCompare(a.receivedAtIso));
  const searchTermsOf = (p: PackageRecord) => [
    ...[p, ...linkedOf(p)].flatMap((r) => [r.trackingNumber, ...(r.altTrackingNumbers ?? [])]),
    p.orderId,
  ];
  const itemsColumn = (fallback: string): Column => ({
    header: 'Items',
    cell: (p) => escapeHtml(p.itemSummary || fallback) + renderEmails(emailsOf(p), gmailSearchUrl(searchTermsOf(p))),
  });
  const trackingColumn: Column = {
    header: 'Tracking / Reference',
    cell: (p) => renderTrackingCell(p) + linkedOf(p).map(renderLinkedLine).join(''),
    sub: renderTrackingCell,
  };
  const eventColumn: Column = { header: 'Location / Event', cell: renderEventCell, sub: renderEventCell };
  const timesColumn: Column = { header: 'Times', width: '165px', cell: timesCell, sub: timesCell };
  const carrierCell = (p: PackageRecord) => (p.carrier ? escapeHtml(p.carrier) : '<span class="meta-text">—</span>');
  const sameParcelButton = (p: PackageRecord) =>
    button(p, '⇄ Same parcel…', 'sameParcel', 'btn-sec', 'This row and another are one parcel (e.g. a courier took over): link them');
  const unlinkButton = (c: PackageRecord, cls = 'btn-sec') =>
    button(c, '⇤ Unlink', 'unlinkParcel', cls, `Make ${escapeHtml(c.trackingNumber || '')} a package of its own again`);
  // Phones hide the sub-rows, so their Unlink buttons sit with the package's own actions
  const narrowUnlinks = (p: PackageRecord) => linkedOf(p).map((c) => unlinkButton(c, 'btn-sec narrow-only')).join('');
  const actionsSub = (c: PackageRecord) => `<div class="actions">${unlinkButton(c)}</div>`;

  const trackedColumns: Column[] = [
    statusColumn('130px'),
    merchantColumn,
    itemsColumn('Package Shipment'),
    { header: 'Carrier', cell: carrierCell, sub: carrierCell },
    trackingColumn,
    eventColumn,
    timesColumn,
    {
      header: 'Actions',
      width: '100px',
      cell: (p) => `
        <div class="actions">
          ${p.status === 'delivered' ? button(p, '↩ Revert', 'revertStatus', 'btn-revert') : button(p, 'Mark Delivered', 'markDelivered')}
          ${p.orderId ? '' : button(p, 'Set order #', 'promptSetOrder', 'btn-sec', 'Link to an order; merges rows of the same order')}
          ${p.status === 'delivered' ? '' : sameParcelButton(p)}
          ${p.status === 'delivered' ? '' : button(p, '→ Manual', 'moveToManual', 'btn-sec', 'Move to Manual orders; carrier sync will not move it back')}
          ${button(p, '⊘ Hide', 'hideRow', 'btn-sec', 'Hide from the dashboard; it keeps syncing and can be unhidden')}
          ${narrowUnlinks(p)}
        </div>`,
      sub: actionsSub,
    },
  ];

  // A delivered package is archived at 17TRACK and never queried again, so "Last checked" would
  // read "not yet known" forever. Show when the row last changed instead.
  const deliveredColumns = trackedColumns.map((c) => (c === timesColumn ? { ...c, cell: deliveredTimesCell } : c));

  // Hidden rows show what they are and can be brought back, nothing more
  const hiddenColumns: Column[] = [
    statusColumn('120px'),
    merchantColumn,
    itemsColumn('Package Shipment'),
    trackingColumn,
    eventColumn,
    timesColumn,
    {
      header: 'Actions',
      width: '100px',
      cell: (p) => `<div class="actions">${button(p, '↺ Unhide', 'unhideRow', 'btn-sec', 'Show on the dashboard again')}</div>`,
    },
  ];

  const miscColumns: Column[] = [
    statusColumn('120px'),
    merchantColumn,
    itemsColumn('Order'),
    {
      header: 'Description / Email Update',
      cell: (p) => `<div class="event-headline misc-note">${escapeHtml(p.lastEventText || p.itemSummary || '—')}</div>`,
    },
    // A package moved to Manual by hand still has its tracking number: render it the same way as
    // an active row (link, alternates, order ID) instead of collapsing the row to its order ID
    trackingColumn,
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
          ${sameParcelButton(p)}
          ${button(p, '⊘ Hide', 'hideRow', 'btn-sec', 'Hide from the dashboard; it keeps syncing and can be unhidden')}
          ${button(p, '✕', 'deleteOrder', 'btn-del', 'Delete order')}
          ${narrowUnlinks(p)}
        </div>`,
      sub: actionsSub,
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
              ? '<span class="gmail-ok">✔ Gmail Connected</span>'
              : '<a href="/auth/google" class="action-btn connect-gmail">🔗 Connect Gmail</a>'}
            <button id="install-btn" class="action-btn btn-sec" onclick="installApp(this)" hidden>⤓ Install app</button>
            <button id="sync-17track-btn" class="action-btn" onclick="trigger17TrackSync(this)">↗ 17TRACK<span class="wide-only"> Sync</span></button>
            <button id="sync-btn" class="action-btn" onclick="triggerSync(this)">↻ Sync<span class="wide-only"> Now</span></button>
            ${options.canSignOut
              ? '<form method="post" action="/logout" id="logout-form"><button type="submit" class="action-btn">Sign out</button></form>'
              : ''}
          </div>
        </header>

        <div class="summary-box">
          Tracking <strong>${topLevel.length}</strong> packages (${active.length} active, ${misc.length} misc, ${delivered.length} delivered).
          <span class="wide-only">Auto-sync runs every 30 minutes; it can only show what 17TRACK already has, and 17TRACK
          re-queries carriers on its own schedule (the <strong>checked</strong> time).
          Times in ${escapeHtml(displayTz())}.</span>
        </div>

        <hr>

        <section>
          <h2>Active Shipments (${active.length})</h2>
          ${renderTable(active, trackedColumns, 'No active shipments currently in transit.', linkedOf)}
        </section>

        <section>
          <h2>Misc / Manual Orders (${misc.length})</h2>
          <p class="meta-text section-note wide-only">Untracked orders, pickup codes, or items unsupported by 17TRACK. Descriptions update from email; status is manual.</p>
          ${renderTable(misc, miscColumns, 'No miscellaneous or untracked orders.', linkedOf)}
        </section>

        <section>
          <h2>Delivered (${delivered.length})</h2>
          ${renderTable(delivered, deliveredColumns, 'No delivered shipments recorded yet.', linkedOf)}
        </section>

        ${
          hidden.length > 0
            ? `<section>
          <details class="hidden-box">
            <summary>Hidden (${hidden.length})</summary>
            <p class="meta-text">Still synced and still in the database, just kept off the tables above.</p>
            ${renderTable(hidden, hiddenColumns, 'Nothing hidden.', linkedOf)}
          </details>
        </section>`
            : ''
        }

      </body>
    </html>
  `;
}
