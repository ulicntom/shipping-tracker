// Dashboard actions. Every handler is called from an onclick attribute rendered by src/views.ts.
'use strict';

/**
 * Sends one request for a button and reloads the page to show the result. On failure it shows
 * the server's error message and enables the button again.
 */
async function send(btn, method, path, body, failure) {
  btn.disabled = true;
  try {
    const res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return window.location.reload();
    const data = await res.json().catch(() => ({}));
    alert(failure + ': ' + (data.error || res.status + ' ' + res.statusText));
  } catch (err) {
    alert(failure + ': ' + err.message);
  }
  btn.disabled = false;
}

function packagePath(btn, action) {
  return '/api/packages/' + btn.dataset.id + (action ? '/' + action : '');
}

function packageName(btn) {
  return btn.dataset.name || 'Package';
}

/** Runs a sync from a header button, which reads "Syncing…" meanwhile. */
async function runSync(btn, path, label, onSuccess) {
  btn.disabled = true;
  const original = btn.innerHTML; // keeps the label's wide-only span
  btn.textContent = 'Syncing…';
  try {
    const res = await fetch(path, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      onSuccess(data);
      window.location.reload();
    } else {
      alert(label + ' failed: ' + (data.error || res.status + ' ' + res.statusText));
    }
  } catch (err) {
    alert(label + ' error: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = original;
  }
}

function triggerSync(btn) {
  return runSync(btn, '/api/sync', 'Sync', () => {});
}

function trigger17TrackSync(btn) {
  return runSync(btn, '/api/sync-17track', '17TRACK Sync', (data) =>
    alert('17TRACK Sync complete! Registered: ' + data.registered + ', Remarks: ' + data.remarksUpdated + ', Archived: ' + data.archived)
  );
}

function markDelivered(btn) {
  if (!confirm('Mark "' + packageName(btn) + '" (#' + btn.dataset.id + ') as Delivered?')) return;
  return send(btn, 'POST', packagePath(btn, 'status'), { status: 'delivered' }, 'Failed to update package');
}

const REVERT_CHOICES = { 1: 'shipped', 2: 'out_for_delivery', 3: 'ordered' };

function revertStatus(btn) {
  const choice = prompt(
    'Revert "' + packageName(btn) + '" (#' + btn.dataset.id + ') to status:\n1 = shipped (default)\n2 = out_for_delivery\n3 = ordered',
    'shipped'
  );
  if (choice === null) return;
  const typed = choice.trim().toLowerCase();
  const status = REVERT_CHOICES[typed] || typed;
  if (!Object.values(REVERT_CHOICES).includes(status)) {
    alert('Invalid status. Please enter shipped, out_for_delivery, or ordered.');
    return;
  }
  return send(btn, 'POST', packagePath(btn, 'status'), { status }, 'Failed to update package');
}

function promptAddTracking(btn) {
  const current = btn.dataset.tracking || '';
  const code = prompt(
    current
      ? 'Replace tracking number for this order.\n\nCurrent: ' + current + '\nIt is kept as an alternate, and the order moves back to Active.'
      : 'Enter carrier tracking number for this order.\n\nThis moves the order to Active.',
    current
  );
  if (!code || !code.trim()) return;
  return send(btn, 'POST', packagePath(btn, 'tracking'), { trackingNumber: code.trim() }, 'Failed to add tracking');
}

function promptSetOrder(btn) {
  const orderId = prompt('Order number (rows with the same order are merged into one):');
  if (!orderId || !orderId.trim()) return;
  return send(btn, 'POST', packagePath(btn, 'order'), { orderId: orderId.trim() }, 'Failed to set order');
}

function moveToManual(btn) {
  if (!confirm('Move "' + packageName(btn) + '" to Manual orders?\n\nIts status becomes manual and carrier sync will not move it back to Active.')) return;
  return send(btn, 'POST', packagePath(btn, 'misc'), { isMisc: true }, 'Failed to move to Manual');
}

function moveToActive(btn) {
  return send(btn, 'POST', packagePath(btn, 'misc'), { isMisc: false }, 'Failed to move to Active');
}

function hideRow(btn) {
  return send(btn, 'POST', packagePath(btn, 'hidden'), { hidden: true }, 'Failed to hide');
}

function unhideRow(btn) {
  return send(btn, 'POST', packagePath(btn, 'hidden'), { hidden: false }, 'Failed to unhide');
}

function describePackage(p) {
  return [p.merchant || 'Unknown', p.itemSummary, p.trackingNumber || (p.orderId ? '#' + p.orderId : '')].filter(Boolean).join(' · ');
}

/**
 * "Same parcel as…": pick the other row of this parcel and, when both have codes, the code with
 * the detailed tracking. That code drives the status; the other stays visible under it.
 */
async function sameParcel(btn) {
  const id = Number(btn.dataset.id);
  let packages;
  try {
    packages = await (await fetch('/api/packages')).json();
  } catch (err) {
    alert('Could not load packages: ' + err.message);
    return;
  }
  const self = packages.find((p) => p.id === id);
  // Newest first (the API's order); delivered rows too, since a handed-over first leg often says delivered
  const candidates = packages.filter((p) => p.id !== id && !p.parentId && !p.isHidden).slice(0, 15);
  if (!self || candidates.length === 0) {
    alert('There is no other package to link with.');
    return;
  }
  const choice = prompt(
    'Which package is the same parcel as\n' + describePackage(self) + '?\n\n' +
      candidates.map((p, i) => i + 1 + ' = ' + describePackage(p)).join('\n')
  );
  if (choice === null) return;
  const other = candidates[Number(choice.trim()) - 1];
  if (!other) {
    alert('Enter one of the listed numbers.');
    return;
  }

  let mainCode = null;
  if (self.trackingNumber && other.trackingNumber) {
    const [newer, older] = [self, other].sort((a, b) => (b.lastEventTimeIso || '').localeCompare(a.lastEventTimeIso || ''));
    const label = (p) => p.trackingNumber + (p.carrier ? ' (' + p.carrier + ')' : '');
    const pick = prompt(
      'Which code has the detailed (last-mile) tracking? It decides the status; the other is shown under it.\n\n' +
        '1 = ' + label(newer) + '\n2 = ' + label(older),
      '1'
    );
    if (pick === null) return;
    const main = { 1: newer, 2: older }[pick.trim()];
    if (!main) {
      alert('Enter 1 or 2.');
      return;
    }
    mainCode = main.trackingNumber;
  }
  return send(btn, 'POST', packagePath(btn, 'same-parcel'), { otherId: other.id, mainCode }, 'Failed to link');
}

function unlinkParcel(btn) {
  if (!confirm('Make ' + btn.dataset.tracking + ' a package of its own again?')) return;
  return send(btn, 'DELETE', packagePath(btn, 'same-parcel'), null, 'Failed to unlink');
}

function deleteOrder(btn) {
  if (!confirm('Are you sure you want to delete order #' + btn.dataset.id + '?')) return;
  return send(btn, 'DELETE', packagePath(btn), null, 'Failed to delete order');
}

// ---------------------------------------------------------------------------
// Installed app (PWA): service worker, install button, stale-page banner, sign-out
// ---------------------------------------------------------------------------

const STALE_AFTER_MS = 2 * 60 * 1000;
const HEALTH_POLL_MS = 5000;
const HEALTH_POLL_LIMIT_MS = 5 * 60 * 1000;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('Service worker registration failed:', err));
}

// Chrome offers installation through this event; the button stays hidden when it never fires
// (already installed, unsupported browser, or running as the installed app).
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event;
  const btn = document.getElementById('install-btn');
  if (btn) btn.hidden = false;
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  const btn = document.getElementById('install-btn');
  if (btn) btn.hidden = true;
});

async function installApp(btn) {
  if (!installPrompt) return;
  btn.hidden = true;
  await installPrompt.prompt();
  installPrompt = null;
}

function pageAgeMs() {
  const renderedAt = Date.parse(document.body.dataset.renderedAt || '');
  return Number.isNaN(renderedAt) ? 0 : Date.now() - renderedAt;
}

/**
 * An old page means the service worker served its cached copy (offline, or the server is still
 * waking up), or the app sat in the background for a while. Say so, and reload as soon as the
 * server answers.
 */
let waitingForServer = false;
async function refreshWhenServerIsUp() {
  if (waitingForServer || pageAgeMs() < STALE_AFTER_MS) return;
  waitingForServer = true;
  const banner = document.getElementById('stale-banner');
  if (banner) banner.hidden = false;
  const giveUpAt = Date.now() + HEALTH_POLL_LIMIT_MS;
  while (Date.now() < giveUpAt) {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (res.ok) {
        window.location.reload();
        return;
      }
    } catch {
      // still offline or waking up
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_MS));
  }
  waitingForServer = false;
}

document.addEventListener('DOMContentLoaded', refreshWhenServerIsUp);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshWhenServerIsUp();
});

// The offline copy of the dashboard holds package data: drop it when signing out
document.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || form.id !== 'logout-form') return;
  event.preventDefault();
  try {
    if ('caches' in window) await caches.delete('pages');
  } catch {
    // best effort
  }
  form.submit();
});
