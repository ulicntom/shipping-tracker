import http from 'node:http';
import {
  initDb,
  getAllPackages,
  markEmailProcessed,
  reconcilePackage,
  deduplicateExistingPackages,
  setPackageStatus,
  setPackageMisc,
  setPackageTrackingNumber,
  deletePackage,
  getTokens,
  saveTokens,
} from './db.ts';
import { getValidAccessToken, fetchUnreadShippingEmails } from './gmail.ts';
import {
  extractShipment,
  extractShipments,
  extractShipmentsWithRegex,
  extractBatchWithGemini,
  getCarrierTrackingUrl,
} from './extractor.ts';
import { syncCarrierStatuses, importDbPackagesTo17Track, rehydrateFrom17Track } from './carrier.ts';
import type { PackageRecord, PackageStatus, TrackingCheckpoint } from './types.ts';

let isSyncing = false;

export async function syncPipeline(): Promise<{
  ingested: number;
  reconciled: number;
  deduplicated?: number;
  carrierUpdates?: number;
}> {
  if (isSyncing) {
    console.log('[SYNC] Sync already in progress, skipping duplicate run.');
    return { ingested: 0, reconciled: 0 };
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.warn('[SYNC] GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET not set in environment.');
    return { ingested: 0, reconciled: 0 };
  }

  isSyncing = true;
  try {
    const token = await getValidAccessToken(clientId, clientSecret);
    const thirtyDaysAgo = Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60;
    const czShippingQuery = `after:${thirtyDaysAgo} (shipped OR tracking OR dispatched OR parcel OR delivery OR zásilka OR zasilka OR balík OR balik OR odesláno OR odeslano OR doručení OR doruceni OR přepravě OR preprave)`;
    const emails = await fetchUnreadShippingEmails(token, thirtyDaysAgo, { query: czShippingQuery });

    console.log(`[SYNC] Found ${emails.length} new unprocessed shipping emails.`);
    let reconciledCount = 0;
    const useRegexOnly = process.env.EXTRACTION_MODE === 'regex' || !process.env.GEMINI_API_KEY?.trim();
    const apiKey = useRegexOnly ? undefined : process.env.GEMINI_API_KEY?.trim();

    if (apiKey && emails.length > 0) {
      console.log(`[SYNC] Batch extracting ${emails.length} emails with Gemini...`);
      let batchResults = new Map<string, any>();
      try {
        batchResults = await extractBatchWithGemini(emails, apiKey);
      } catch (batchErr) {
        console.warn(`[SYNC] Batch Gemini extraction failed, falling back to deterministic regex:`, batchErr);
      }

      for (const email of emails) {
        try {
          const res = batchResults.get(email.gmailMessageId);
          const shipments = res && res.isShipping !== false
            ? res.shipments
            : extractShipmentsWithRegex(email);

          let anyShipping = false;
          for (const shipment of shipments) {
            if (shipment.isShipping) {
              reconcilePackage({
                threadId: email.threadId,
                messageId: email.gmailMessageId,
                shipment,
                receivedAtIso: email.receivedAtIso,
              });
              anyShipping = true;
              reconciledCount++;
            }
          }
          markEmailProcessed(email.gmailMessageId, email.receivedAtIso, anyShipping);
        } catch (err) {
          console.error(`[SYNC] Failed to process email ${email.gmailMessageId}:`, err);
        }
      }
    } else {
      // Offline / regex mode
      for (const email of emails) {
        try {
          const shipments = extractShipmentsWithRegex(email);
          let anyShipping = false;
          for (const shipment of shipments) {
            if (shipment.isShipping) {
              reconcilePackage({
                threadId: email.threadId,
                messageId: email.gmailMessageId,
                shipment,
                receivedAtIso: email.receivedAtIso,
              });
              anyShipping = true;
              reconciledCount++;
            }
          }
          markEmailProcessed(email.gmailMessageId, email.receivedAtIso, anyShipping);
        } catch (err) {
          console.error(`[SYNC] Failed to process email ${email.gmailMessageId}:`, err);
        }
      }
    }

    // Run retroactive deduplication & merge duplicate order/handover records
    const dedupeRes = deduplicateExistingPackages();
    if (dedupeRes.merged > 0) {
      console.log(`[SYNC] Deduplicated and combined ${dedupeRes.merged} package records.`);
    }

    // Sync live carrier statuses for active shipments
    const carrierRes = await syncCarrierStatuses();
    if (carrierRes.updated > 0) {
      console.log(`[SYNC] Updated ${carrierRes.updated} packages from live carrier queries.`);
    }

    console.log(
      `[SYNC] Completed! Reconciled ${reconciledCount} email updates, ${dedupeRes.merged} merged, ${carrierRes.updated} carrier status updates.`
    );
    return {
      ingested: emails.length,
      reconciled: reconciledCount,
      deduplicated: dedupeRes.merged,
      carrierUpdates: carrierRes.updated,
    };
  } finally {
    isSyncing = false;
  }
}

function escapeHtml(str?: string | null): string {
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

  let altCodes: string[] = [];
  if (pkg.altTrackingNumbers) {
    if (Array.isArray(pkg.altTrackingNumbers)) {
      altCodes = pkg.altTrackingNumbers.map((c) => String(c).trim()).filter(Boolean);
    } else if (typeof pkg.altTrackingNumbers === 'string') {
      try {
        const parsed = JSON.parse(pkg.altTrackingNumbers);
        if (Array.isArray(parsed)) {
          altCodes = parsed.map((c) => String(c).trim()).filter(Boolean);
        }
      } catch {
        altCodes = [];
      }
    }
  }

  if (!primary && altCodes.length === 0) {
    if (orderId) {
      return `<code class="ref-only" title="Order / Pickup Reference">#${escapeHtml(orderId)}</code>`;
    }
    return `<span class="muted">No code</span>`;
  }

  const primaryUrl = getCarrierTrackingUrl(pkg.carrier, primary);
  const primaryHtml = primaryUrl
    ? `<a href="${primaryUrl}" target="_blank" rel="noopener noreferrer"><code>${escapeHtml(primary)}</code></a>`
    : `<code>${escapeHtml(primary)}</code>`;

  const altHtml = altCodes
    .map((code) => {
      const url = getCarrierTrackingUrl(pkg.carrier, code);
      return url
        ? `<a href="${url}" target="_blank" rel="noopener noreferrer" class="alt-code"><code>${escapeHtml(code)}</code></a>`
        : `<code class="alt-code">${escapeHtml(code)}</code>`;
    })
    .join(' ');

  const orderBadge =
    orderId && orderId !== primary
      ? `<div class="order-sub" style="font-size: 0.8em; margin-top: 2px;">Order: <code>#${escapeHtml(orderId)}</code></div>`
      : '';

  return `
    <div class="tracking-cell">
      <div>${primaryHtml}</div>
      ${altHtml ? `<div class="alt-list" style="font-size: 0.8em; margin-top: 2px;">Alt: ${altHtml}</div>` : ''}
      ${orderBadge}
    </div>
  `;
}

function formatShortTime(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function renderEventCell(pkg: PackageRecord): string {
  const eventText = (pkg.lastEventText ?? pkg.last_event_text ?? '').trim();
  const location = (pkg.latestLocation ?? '').trim();
  const timeLabel = formatShortTime(
    pkg.lastEventTimeIso ?? pkg.last_event_time_iso ?? pkg.updatedAtIso
  );

  let checkpoints: TrackingCheckpoint[] = [];
  const eventsRaw = pkg.eventsJson ?? pkg.events_json;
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
  if (timeLabel) {
    metaParts.push(escapeHtml(timeLabel));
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

function renderDashboardHtml(packages: PackageRecord[]): string {
  const active = packages.filter((p) => p.status !== 'delivered' && !p.isMisc);
  const misc = packages.filter((p) => p.status !== 'delivered' && Boolean(p.isMisc));
  const delivered = packages.filter((p) => p.status === 'delivered');
  const isGmailConnected = Boolean(getTokens() || process.env.GMAIL_REFRESH_TOKEN);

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

  const renderTable = (items: PackageRecord[], emptyMsg: string) => {
    if (items.length === 0) {
      return `<p class="empty-msg">${emptyMsg}</p>`;
    }

    return `
      <table>
        <thead>
          <tr>
            <th style="width: 130px;">Status</th>
            <th>Merchant</th>
            <th>Items</th>
            <th>Carrier</th>
            <th>Tracking / Reference</th>
            <th>Location / Event</th>
            <th style="width: 130px;">Updated</th>
            <th style="width: 100px;">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map((pkg) => {
              const updatedDate = pkg.updatedAtIso
                ? new Date(pkg.updatedAtIso).toLocaleString('en-US', {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })
                : '—';

              const actionBtn =
                pkg.status !== 'delivered' && pkg.id
                  ? `<button class="action-btn" data-id="${pkg.id}" data-name="${escapeHtml(pkg.merchant || 'Package')}" onclick="markDelivered(this)">Mark Delivered</button>`
                  : pkg.id
                  ? `<button class="action-btn btn-revert" data-id="${pkg.id}" data-name="${escapeHtml(pkg.merchant || 'Package')}" onclick="revertStatus(this)">↩ Revert</button>`
                  : '<span class="meta-text">—</span>';

              return `
                <tr>
                  <td>${formatStatus(pkg.status)}</td>
                  <td><strong>${escapeHtml(pkg.merchant || 'Unknown')}</strong></td>
                  <td>${escapeHtml(pkg.itemSummary || 'Package Shipment')}</td>
                  <td>${pkg.carrier ? escapeHtml(pkg.carrier) : '<span class="meta-text">—</span>'}</td>
                  <td>${renderTrackingCell(pkg)}</td>
                  <td>${renderEventCell(pkg)}</td>
                  <td class="meta-text">${updatedDate}</td>
                  <td>${actionBtn}</td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    `;
  };

  const renderMiscTable = (items: PackageRecord[], emptyMsg: string) => {
    if (items.length === 0) {
      return `<p class="empty-msg">${emptyMsg}</p>`;
    }

    return `
      <table>
        <thead>
          <tr>
            <th style="width: 120px;">Status</th>
            <th>Merchant</th>
            <th>Items</th>
            <th>Description / Email Update</th>
            <th>Reference / Order ID</th>
            <th style="width: 130px;">Updated</th>
            <th style="width: 140px;">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map((pkg) => {
              const updatedDate = pkg.updatedAtIso
                ? new Date(pkg.updatedAtIso).toLocaleString('en-US', {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })
                : '—';

              const desc = pkg.lastEventText || pkg.itemSummary || '—';
              const refId = pkg.orderId || pkg.trackingNumber || 'Manual';

              return `
                <tr>
                  <td>${formatStatus(pkg.status)}</td>
                  <td><strong>${escapeHtml(pkg.merchant || 'Unknown')}</strong></td>
                  <td>${escapeHtml(pkg.itemSummary || 'Order')}</td>
                  <td><div class="event-headline" style="color: #1d4ed8; font-weight: 500;">${escapeHtml(desc)}</div></td>
                  <td><code class="ref-only">#${escapeHtml(refId)}</code></td>
                  <td class="meta-text">${updatedDate}</td>
                  <td>
                    <div style="display: flex; gap: 4px; flex-wrap: nowrap;">
                      <button class="action-btn" data-id="${pkg.id}" data-name="${escapeHtml(pkg.merchant || 'Order')}" onclick="markDelivered(this)">Delivered</button>
                      <button class="action-btn btn-sec" data-id="${pkg.id}" onclick="promptAddTracking(this)" title="Assign carrier tracking code">+ Track</button>
                      <button class="action-btn btn-del" data-id="${pkg.id}" onclick="deleteOrder(this)" title="Delete order">✕</button>
                    </div>
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    `;
  };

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
          .event-cell { line-height: 1.35; }
          .event-headline { font-weight: 500; font-size: 0.85rem; }
          .event-meta { font-size: 0.78rem; color: #555; margin-top: 2px; }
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
          </div>
        </header>

        <div class="summary-box">
          Tracking <strong>${packages.length}</strong> packages (${active.length} active, ${misc.length} misc, ${delivered.length} delivered).
          Auto-sync runs every 30 minutes.
        </div>

        <hr>

        <section>
          <h2>Active Shipments (${active.length})</h2>
          ${renderTable(active, 'No active shipments currently in transit.')}
        </section>

        <section>
          <h2>Misc / Manual Orders (${misc.length})</h2>
          <p class="meta-text" style="margin-top: -6px; margin-bottom: 10px;">Untracked orders, pickup codes, or items unsupported by 17TRACK. Descriptions update from email; status is manual.</p>
          ${renderMiscTable(misc, 'No miscellaneous or untracked orders.')}
        </section>

        <section>
          <h2>Delivered (${delivered.length})</h2>
          ${renderTable(delivered, 'No delivered shipments recorded yet.')}
        </section>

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
            const code = prompt('Enter carrier tracking number for this order:');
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

export function createServer(): http.Server {
  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`);

    // GET / -> Web Dashboard
    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const packages = getAllPackages();
      const html = renderDashboardHtml(packages);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // GET /api/packages -> JSON list of packages
    if (req.method === 'GET' && reqUrl.pathname === '/api/packages') {
      const packages = getAllPackages();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(packages));
      return;
    }

    // POST /api/packages/:id/status -> Manual package status update (e.g. mark delivered)
    const statusMatch = reqUrl.pathname.match(/^\/api\/packages\/([0-9]+)\/status$/);
    if (req.method === 'POST' && statusMatch) {
      const pkgId = Number(statusMatch[1]);
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}') as { status?: string };
          const status = (payload.status || 'delivered') as PackageStatus;
          const ok = setPackageStatus(pkgId, status);
          if (ok) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, id: pkgId, status }));
          } else {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Package not found' }));
          }
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        }
      });
      return;
    }

    // POST /api/packages/:id/misc -> Toggle or set is_misc flag
    const miscMatch = reqUrl.pathname.match(/^\/api\/packages\/([0-9]+)\/misc$/);
    if (req.method === 'POST' && miscMatch) {
      const pkgId = Number(miscMatch[1]);
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}') as { isMisc?: boolean };
          const isMisc = payload.isMisc !== undefined ? Boolean(payload.isMisc) : true;
          const ok = setPackageMisc(pkgId, isMisc);
          if (ok) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, id: pkgId, isMisc }));
          } else {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Package not found' }));
          }
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        }
      });
      return;
    }

    // POST /api/packages/:id/tracking -> Assign tracking number to a package (promotes misc to tracked)
    const trackingMatch = reqUrl.pathname.match(/^\/api\/packages\/([0-9]+)\/tracking$/);
    if (req.method === 'POST' && trackingMatch) {
      const pkgId = Number(trackingMatch[1]);
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}') as { trackingNumber?: string };
          if (!payload.trackingNumber || !payload.trackingNumber.trim()) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'trackingNumber is required' }));
            return;
          }
          const ok = setPackageTrackingNumber(pkgId, payload.trackingNumber.trim());
          if (ok) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, id: pkgId, trackingNumber: payload.trackingNumber.trim() }));
          } else {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Package not found or tracking number invalid' }));
          }
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        }
      });
      return;
    }

    // DELETE /api/packages/:id -> Delete a package / misc order
    const deleteMatch = reqUrl.pathname.match(/^\/api\/packages\/([0-9]+)$/);
    if (req.method === 'DELETE' && deleteMatch) {
      const pkgId = Number(deleteMatch[1]);
      const ok = deletePackage(pkgId);
      if (ok) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, id: pkgId }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Package not found' }));
      }
      return;
    }

    // GET /api/health -> Cloud health check
    if (req.method === 'GET' && reqUrl.pathname === '/api/health') {
      const packages = getAllPackages();
      const hasAuth = Boolean(getTokens() || process.env.GMAIL_REFRESH_TOKEN);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          uptimeSeconds: Math.floor(process.uptime()),
          packagesCount: packages.length,
          gmailConnected: hasAuth,
          timestamp: new Date().toISOString(),
        })
      );
      return;
    }

    // GET /auth/google -> Initiate Google OAuth flow in browser
    if (req.method === 'GET' && reqUrl.pathname === '/auth/google') {
      const clientId = process.env.GOOGLE_CLIENT_ID;
      if (!clientId) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('GOOGLE_CLIENT_ID is not configured in server environment.');
        return;
      }
      const proto =
        req.headers['x-forwarded-proto'] ||
        ('encrypted' in req.socket && (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http');
      const host = req.headers.host || 'localhost:3000';
      const redirectUri = `${proto}://${host}/oauth2callback`;

      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/gmail.readonly');
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent');

      res.writeHead(302, { Location: authUrl.toString() });
      res.end();
      return;
    }

    // GET /oauth2callback -> Handle Google OAuth redirect callback
    if (req.method === 'GET' && reqUrl.pathname === '/oauth2callback') {
      const code = reqUrl.searchParams.get('code');
      const error = reqUrl.searchParams.get('error');

      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<h1>Authentication Failed</h1><p>${escapeHtml(error)}</p><a href="/">Return to Dashboard</a>`);
        return;
      }

      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Missing code parameter</h1><a href="/">Return to Dashboard</a>');
        return;
      }

      const clientId = process.env.GOOGLE_CLIENT_ID;
      const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET not configured.');
        return;
      }

      try {
        const proto =
        req.headers['x-forwarded-proto'] ||
        ('encrypted' in req.socket && (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http');
        const host = req.headers.host || 'localhost:3000';
        const redirectUri = `${proto}://${host}/oauth2callback`;

        const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
          }).toString(),
        });

        if (!tokenResponse.ok) {
          const errText = await tokenResponse.text();
          throw new Error(`Token exchange failed (${tokenResponse.status}): ${errText}`);
        }

        const data = (await tokenResponse.json()) as {
          access_token: string;
          refresh_token?: string;
          expires_in: number;
        };

        saveTokens({
          accessToken: data.access_token,
          refreshToken: data.refresh_token || '',
          expiresAtMs: Date.now() + (data.expires_in || 3600) * 1000,
        });

        console.log('[AUTH] Gmail account successfully connected via web login!');
        if (data.refresh_token) {
          console.log(`[AUTH] GMAIL_REFRESH_TOKEN=${data.refresh_token}`);
        }

        // Trigger background sync after login
        syncPipeline().catch((err) => console.error('[AUTH] Post-login sync error:', err.message));

        res.writeHead(302, { Location: '/?connected=1' });
        res.end();
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<h1>Authentication Error</h1><p>${escapeHtml(
            err instanceof Error ? err.message : String(err)
          )}</p><a href="/">Return to Dashboard</a>`
        );
      }
      return;
    }

    // GET or POST /api/sync -> Manual sync trigger (also supports uptime monitor GET pings)
    if ((req.method === 'GET' || req.method === 'POST') && reqUrl.pathname === '/api/sync') {
      try {
        const result = await syncPipeline();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, ...result }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    // POST /api/sync-17track -> Manual 17TRACK account import / sync
    if (req.method === 'POST' && reqUrl.pathname === '/api/sync-17track') {
      try {
        const result = await importDbPackagesTo17Track({ includeDelivered: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, ...result }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    // POST /api/webhook -> Carrier or external tracking webhook receiver
    if (req.method === 'POST' && reqUrl.pathname === '/api/webhook') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          console.log('[WEBHOOK] Received webhook payload:', payload);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ received: true }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });
}

import { fileURLToPath } from 'node:url';

// Start standalone server when executed directly as main script
const isDirectExecution = Boolean(process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]);
if (isDirectExecution) {
  initDb();
  deduplicateExistingPackages();

  // If newly initialized or empty database on cold start, rehydrate from 17TRACK cloud account
  if (getAllPackages().length === 0) {
    rehydrateFrom17Track()
      .then(() => {
        deduplicateExistingPackages();
      })
      .catch((err) => {
        console.warn('[INIT] 17TRACK rehydration skipped:', err instanceof Error ? err.message : String(err));
      });
  }

  const port = Number(process.env.PORT) || 3000;
  const server = createServer();

  server.listen(port, '0.0.0.0', () => {
    console.log(`\n=================================================`);
    console.log(`📦 Package Tracker Daemon running on http://localhost:${port}`);
    console.log(`=================================================`);
    console.log(`Background sync scheduled every 30 minutes.\n`);

    // Trigger initial sync on startup
    syncPipeline().catch((err) => {
      console.error('[INIT] Initial sync error:', err.message);
    });

    // Schedule background sync loop every 30 minutes
    setInterval(() => {
      syncPipeline().catch((err) => {
        console.error('[CRON] 30-minute sync loop error:', err.message);
      });
    }, 30 * 60 * 1000);
  });
}
