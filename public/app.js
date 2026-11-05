// Dashboard actions. Every handler is called from an onclick attribute rendered by src/views.ts.
'use strict';

async function trigger17TrackSync(btn) {
  btn.disabled = true;
  const original = btn.innerHTML; // keeps the label's wide-only span
  btn.textContent = 'Syncing…';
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
    btn.innerHTML = original;
  }
}

async function triggerSync(btn) {
  btn.disabled = true;
  const original = btn.innerHTML;
  btn.textContent = 'Syncing…';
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
    btn.innerHTML = original;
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
    'Revert "' + name + '" (#' + id + ') to status:\n1 = shipped (default)\n2 = out_for_delivery\n3 = ordered',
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
      ? 'Replace tracking number for this order.\n\nCurrent: ' + current + '\nIt is kept as an alternate, and the order moves back to Active.'
      : 'Enter carrier tracking number for this order.\n\nThis moves the order to Active.',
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
  if (!confirm('Move "' + name + '" to Manual orders?\n\nIts status becomes manual and carrier sync will not move it back to Active.')) return;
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
