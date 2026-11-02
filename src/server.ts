import http from 'node:http';
import { initDb, getAllPackages, markEmailProcessed, reconcilePackage } from './db.ts';
import { getValidAccessToken, fetchUnreadShippingEmails } from './gmail.ts';
import { extractShipment, getCarrierTrackingUrl } from './extractor.ts';
import type { PackageRecord } from './types.ts';

let isSyncing = false;

export async function syncPipeline(): Promise<{ ingested: number; reconciled: number }> {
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

    for (const email of emails) {
      try {
        const shipment = await extractShipment(email);

        if (shipment.isShipping) {
          reconcilePackage({
            threadId: email.threadId,
            messageId: email.gmailMessageId,
            shipment,
            receivedAtIso: email.receivedAtIso,
          });
          markEmailProcessed(email.gmailMessageId, email.receivedAtIso, true);
          reconciledCount++;
        } else {
          markEmailProcessed(email.gmailMessageId, email.receivedAtIso, false);
        }
      } catch (err) {
        console.error(`[SYNC] Failed to process email ${email.gmailMessageId}:`, err);
      }
    }

    console.log(`[SYNC] Completed! Reconciled ${reconciledCount} package updates.`);
    return { ingested: emails.length, reconciled: reconciledCount };
  } finally {
    isSyncing = false;
  }
}

function renderDashboardHtml(packages: PackageRecord[]): string {
  const active = packages.filter((p) => p.status !== 'delivered');
  const delivered = packages.filter((p) => p.status === 'delivered');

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
            <th>Tracking #</th>
            <th>Order ID</th>
            <th>Last Location</th>
            <th style="width: 140px;">Updated</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map((pkg) => {
              const url = getCarrierTrackingUrl(pkg.carrier, pkg.trackingNumber, pkg.orderId);
              const trackLink = pkg.trackingNumber
                ? url
                  ? `<a href="${url}" target="_blank" rel="noopener noreferrer" class="mono">${pkg.trackingNumber}</a>`
                  : `<span class="mono">${pkg.trackingNumber}</span>`
                : '<span class="meta-text">—</span>';

              const orderId = pkg.orderId
                ? url && !pkg.trackingNumber
                  ? `<a href="${url}" target="_blank" rel="noopener noreferrer" class="mono">${pkg.orderId}</a>`
                  : `<span class="mono">${pkg.orderId}</span>`
                : '<span class="meta-text">—</span>';

              const updatedDate = pkg.updatedAtIso
                ? new Date(pkg.updatedAtIso).toLocaleString('en-US', {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })
                : '—';

              return `
                <tr>
                  <td>${formatStatus(pkg.status)}</td>
                  <td><strong>${pkg.merchant || 'Unknown'}</strong></td>
                  <td>${pkg.itemSummary || 'Package Shipment'}</td>
                  <td>${pkg.carrier || '<span class="meta-text">—</span>'}</td>
                  <td>${trackLink}</td>
                  <td>${orderId}</td>
                  <td>${pkg.latestLocation || '<span class="meta-text">—</span>'}</td>
                  <td class="meta-text">${updatedDate}</td>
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
          }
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
        </style>
      </head>
      <body>
        <header>
          <div>
            <h1>Package Tracker</h1>
          </div>
          <div>
            <button id="sync-btn" onclick="triggerSync(this)">↻ Sync Now</button>
          </div>
        </header>

        <div class="summary-box">
          Tracking <strong>${packages.length}</strong> packages (${active.length} active, ${delivered.length} delivered).
          Auto-sync runs every 30 minutes.
        </div>

        <hr>

        <section>
          <h2>Active Shipments (${active.length})</h2>
          ${renderTable(active, 'No active shipments currently in transit.')}
        </section>

        <section>
          <h2>Delivered (${delivered.length})</h2>
          ${renderTable(delivered, 'No delivered shipments recorded yet.')}
        </section>

        <script>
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

    // POST /api/sync -> Manual sync trigger
    if (req.method === 'POST' && reqUrl.pathname === '/api/sync') {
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
