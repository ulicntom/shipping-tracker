import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { initDb, closeDb, reconcilePackage, getAllPackages } from '../src/db.ts';
import { fetchCeskaPostaTracking, syncCarrierStatuses } from '../src/carrier.ts';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  initDb(':memory:');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeDb();
});

test('fetchCeskaPostaTracking parses delivery event correctly', async () => {
  globalThis.fetch = async () => {
    const mockHtml = `
      <html>
        <body>
          <table class="table">
            <tr><th>Číslo zásilky</th><th>Datum</th><th>Místo vzniku</th></tr>
            <tr><td>CE471904212DE Dodání zásilky. 23.10.2026 19007 Depo Praha 703</td></tr>
            <tr><td>22.10.2026 Zásilka v přepravě.</td></tr>
          </table>
        </body>
      </html>
    `;
    return new Response(mockHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
  };

  const result = await fetchCeskaPostaTracking('CE471904212DE');
  assert.ok(result);
  assert.strictEqual(result.trackingNumber, 'CE471904212DE');
  assert.strictEqual(result.status, 'delivered');
  assert.ok(result.lastEventText?.includes('Dodání zásilky'));
  assert.strictEqual(result.carrier, 'Česká pošta');
});

test('syncCarrierStatuses updates active packages from carrier tracking', async () => {
  // Insert package that is out_for_delivery
  reconcilePackage({
    threadId: 'pkg-th-1',
    messageId: 'pkg-msg-1',
    receivedAtIso: '2026-10-20T10:00:00.000Z',
    shipment: {
      isShipping: true,
      trackingNumber: 'CE471904212DE',
      carrier: 'Česká pošta',
      status: 'out_for_delivery',
    },
  });

  globalThis.fetch = async () => {
    const mockHtml = `
      <table>
        <tr><th>Číslo zásilky</th></tr>
        <tr><td>CE471904212DE Dodání zásilky. 23.10.2026 19007 Depo Praha 703</td></tr>
      </table>
    `;
    return new Response(mockHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
  };

  const syncRes = await syncCarrierStatuses();
  assert.strictEqual(syncRes.updated, 1);

  const pkgs = getAllPackages();
  assert.strictEqual(pkgs.length, 1);
  assert.strictEqual(pkgs[0].status, 'delivered');
  assert.strictEqual(pkgs[0].statusRank, 4);
});
