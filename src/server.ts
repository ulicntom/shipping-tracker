import http from 'node:http';
import { initDb, getAllPackages, markEmailProcessed, reconcilePackage } from './db.ts';
import { getValidAccessToken, fetchUnreadShippingEmails } from './gmail.ts';
import { extractShipment } from './extractor.ts';
import type { PackageRecord } from './types.ts';

let isSyncing = false;

export function getCarrierTrackingUrl(
  carrier?: string | null,
  tracking?: string | null,
  orderId?: string | null
): string | null {
  if (!tracking || tracking.trim().length === 0) {
    if (orderId && carrier?.toLowerCase().includes('amazon')) {
      return `https://www.amazon.com/your-orders/orders?search=${encodeURIComponent(orderId)}`;
    }
    return null;
  }

  const clean = tracking.trim();
  const c = (carrier || '').toLowerCase();

  if (c.includes('ups') || clean.startsWith('1Z')) {
    return `https://www.ups.com/track?tracknum=${encodeURIComponent(clean)}`;
  }
  if (c.includes('fedex')) {
    return `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(clean)}`;
  }
  if (c.includes('usps') || clean.startsWith('94') || clean.startsWith('92')) {
    return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(clean)}`;
  }
  if (c.includes('dhl')) {
    return `https://www.dhl.com/en/express/tracking.html?AWB=${encodeURIComponent(clean)}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(clean + ' tracking')}`;
}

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
    const emails = await fetchUnreadShippingEmails(token, thirtyDaysAgo);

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

  const renderBadge = (status: string) => {
    const colors: Record<string, { bg: string; text: string; label: string }> = {
      ordered: { bg: '#451a03', text: '#fde68a', label: 'Ordered' },
      shipped: { bg: '#1e3a8a', text: '#93c5fd', label: 'Shipped' },
      out_for_delivery: { bg: '#581c87', text: '#e9d5ff', label: 'Out for Delivery' },
      delivered: { bg: '#064e3b', text: '#a7f3d0', label: 'Delivered' },
      exception: { bg: '#7f1d1d', text: '#fca5a5', label: 'Exception' },
    };
    const c = colors[status] || { bg: '#334155', text: '#cbd5e1', label: status };
    return `<span style="display: inline-block; padding: 4px 10px; font-size: 0.75rem; font-weight: 600; border-radius: 9999px; background: ${c.bg}; color: ${c.text}; text-transform: uppercase; letter-spacing: 0.05em;">${c.label}</span>`;
  };

  const renderCard = (pkg: PackageRecord) => {
    const trackingUrl = getCarrierTrackingUrl(pkg.carrier, pkg.trackingNumber, pkg.orderId);
    const trackingLink = trackingUrl
      ? `<a href="${trackingUrl}" target="_blank" rel="noopener noreferrer" style="color: #60a5fa; text-decoration: none; font-family: monospace; font-size: 0.95rem;">${pkg.trackingNumber || 'Track Order ↗'}</a>`
      : `<span style="color: #64748b; font-size: 0.9rem;">No tracking code yet</span>`;

    return `
      <div style="background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 20px; margin-bottom: 16px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.2);">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 12px;">
          <div>
            <div style="font-size: 0.85rem; font-weight: 600; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.05em;">${pkg.merchant || 'Merchant'}</div>
            <div style="font-size: 1.15rem; font-weight: 600; color: #f8fafc; margin-top: 2px;">${pkg.itemSummary || 'Package Shipment'}</div>
          </div>
          <div>${renderBadge(pkg.status)}</div>
        </div>

        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; padding-top: 12px; border-top: 1px solid #334155; font-size: 0.875rem;">
          <div>
            <span style="color: #64748b; display: block; font-size: 0.75rem; text-transform: uppercase;">Carrier</span>
            <span style="color: #e2e8f0; font-weight: 500;">${pkg.carrier || 'Pending'}</span>
          </div>
          <div>
            <span style="color: #64748b; display: block; font-size: 0.75rem; text-transform: uppercase;">Tracking</span>
            ${trackingLink}
          </div>
          ${pkg.orderId ? `
          <div>
            <span style="color: #64748b; display: block; font-size: 0.75rem; text-transform: uppercase;">Order ID</span>
            <span style="color: #cbd5e1; font-family: monospace;">${pkg.orderId}</span>
          </div>` : ''}
          <div>
            <span style="color: #64748b; display: block; font-size: 0.75rem; text-transform: uppercase;">Last Update</span>
            <span style="color: #cbd5e1;">${new Date(pkg.updatedAtIso).toLocaleString()}</span>
          </div>
        </div>
      </div>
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
          * { box-sizing: border-box; margin: 0; padding: 0; }
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background: #0f172a; color: #f8fafc; line-height: 1.5; padding: 24px; }
          .container { max-width: 900px; margin: 0 auto; }
          .btn-sync { background: #3b82f6; color: white; border: none; padding: 8px 16px; border-radius: 8px; font-weight: 600; cursor: pointer; transition: background 0.15s; }
          .btn-sync:hover { background: #2563eb; }
          .btn-sync:disabled { opacity: 0.6; cursor: not-allowed; }
        </style>
      </head>
      <body>
        <div class="container">
          <header style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 28px; padding-bottom: 20px; border-bottom: 1px solid #1e293b;">
            <div>
              <h1 style="font-size: 1.75rem; font-weight: 700; color: #f8fafc;">📦 Package Tracker</h1>
              <p style="color: #64748b; font-size: 0.9rem; margin-top: 4px;">Zero-dependency native background daemon &amp; dashboard</p>
            </div>
            <div>
              <button class="btn-sync" onclick="triggerSync(this)">↻ Sync Now</button>
            </div>
          </header>

          <section style="margin-bottom: 36px;">
            <h2 style="font-size: 1.15rem; font-weight: 600; color: #38bdf8; margin-bottom: 16px; display: flex; align-items: center; gap: 8px;">
              <span>🚚 Active In-Transit</span>
              <span style="background: #0369a1; color: white; font-size: 0.75rem; padding: 2px 8px; border-radius: 999px;">${active.length}</span>
            </h2>
            ${active.length > 0 ? active.map(renderCard).join('') : '<p style="color: #64748b; background: #1e293b; padding: 24px; border-radius: 12px; text-align: center;">No shipments currently in transit.</p>'}
          </section>

          <section>
            <h2 style="font-size: 1.15rem; font-weight: 600; color: #4ade80; margin-bottom: 16px; display: flex; align-items: center; gap: 8px;">
              <span>✅ Delivered</span>
              <span style="background: #15803d; color: white; font-size: 0.75rem; padding: 2px 8px; border-radius: 999px;">${delivered.length}</span>
            </h2>
            ${delivered.length > 0 ? delivered.map(renderCard).join('') : '<p style="color: #64748b; background: #1e293b; padding: 24px; border-radius: 12px; text-align: center;">No delivered shipments yet.</p>'}
          </section>
        </div>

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
              alert('Sync network error: ' + err.message);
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
