import { getValidAccessToken, fetchUnreadShippingEmails } from '../src/gmail.ts';
import { getCarrierTrackingUrl } from '../src/extractor.ts';
import { extractEmails, shippingQuery } from '../src/pipeline.ts';
import type { ExtractedShipment } from '../src/types.ts';
import { getDb, getTokens, initDb } from '../src/db.ts';
import type { ParsedEmail } from '../src/types.ts';

// 30 days of realistic test emails spanning the last month for simulation or fallback
function generateMonthMockEmails(): ParsedEmail[] {
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;

  return [
    {
      gmailMessageId: 'mock-msg-01',
      threadId: 'mock-th-01',
      subject: 'Your Amazon.com order of "Sony WH-1000XM5 Headphones" has shipped!',
      sender: 'auto-confirm@amazon.com',
      receivedAtIso: new Date(now - 28 * dayMs).toISOString(),
      cleanBody: 'Your order #112-9876543-1234567 has shipped with UPS. Tracking number: 1Z9999999999999999. Estimated delivery in 2 days.',
    },
    {
      gmailMessageId: 'mock-msg-02',
      threadId: 'mock-th-02',
      subject: 'Alza.cz: Objednávka 241982312 byla odeslána přes Zásilkovnu',
      sender: 'objednavky@alza.cz',
      receivedAtIso: new Date(now - 25 * dayMs).toISOString(),
      cleanBody: 'Vaše objednávka č. 241982312 byla předána přepravci Zásilkovna. Sledovací číslo zásilky je Z9876543210. Zásilka směřuje do AlzaBoxu.',
    },
    {
      gmailMessageId: 'mock-msg-03',
      threadId: 'mock-th-03',
      subject: 'Informace o doručení balíku PPL: 41234567890',
      sender: 'info@ppl.cz',
      receivedAtIso: new Date(now - 21 * dayMs).toISOString(),
      cleanBody: 'Dobrý den, balík číslo 41234567890 byl dnes úspěšně doručen na Vaši adresu. Děkujeme, že využíváte služby PPL.',
    },
    {
      gmailMessageId: 'mock-msg-04',
      threadId: 'mock-th-04',
      subject: 'Out for delivery: Logitech MX Master 3S',
      sender: 'ship-confirm@amazon.com',
      receivedAtIso: new Date(now - 18 * dayMs).toISOString(),
      cleanBody: 'Order #114-1234567-7654321 is on its way to your door today via Amazon Logistics. Tracking number: TBA123456789012.',
    },
    {
      gmailMessageId: 'mock-msg-05',
      threadId: 'mock-th-05',
      subject: 'Česká pošta: Převzetí zásilky do přepravy',
      sender: 'ceskaposta@cpost.cz',
      receivedAtIso: new Date(now - 14 * dayMs).toISOString(),
      cleanBody: 'Převzali jsme do přepravy zásilku DR1234567890C od odesílatele Knihy Kosmas. Balík je na cestě na Vaši dodací poštu.',
    },
    {
      gmailMessageId: 'mock-msg-06',
      threadId: 'mock-th-06',
      subject: 'DPD CZ: Váš balík 01234567890123 bude doručován zítra',
      sender: 'dpd@dpd.cz',
      receivedAtIso: new Date(now - 10 * dayMs).toISOString(),
      cleanBody: 'Zásilka od obchodu CZC.cz číslo 01234567890123 byla naložena k rozvozu kurýrem DPD. Předpokládaný čas doručení 10:00 - 11:00.',
    },
    {
      gmailMessageId: 'mock-msg-07',
      threadId: 'mock-th-07',
      subject: 'GLS: Informace o zásilce 12345678901',
      sender: 'noreply@gls-czech.com',
      receivedAtIso: new Date(now - 7 * dayMs).toISOString(),
      cleanBody: 'Zásilka s podacím číslem 12345678901 byla převzata na depu GLS a odeslána příjemci.',
    },
    {
      gmailMessageId: 'mock-msg-08',
      threadId: 'mock-th-08',
      subject: 'DHL Express Shipment Notification: Waybill 1234567890',
      sender: 'track@dhl.com',
      receivedAtIso: new Date(now - 4 * dayMs).toISOString(),
      cleanBody: 'Your shipment with DHL Express Waybill # 1234567890 has been picked up from Prague and is in transit to destination.',
    },
    {
      gmailMessageId: 'mock-msg-09',
      threadId: 'mock-th-09',
      subject: 'Balíkovna: Balík byl připraven k vyzvednutí',
      sender: 'balikovna@cpost.cz',
      receivedAtIso: new Date(now - 2 * dayMs).toISOString(),
      cleanBody: 'Váš balík s číslem DR9988776655C je ode dneška připraven k vyzvednutí v Balíkovna boxu na Hlavním nádraží.',
    },
    {
      gmailMessageId: 'mock-msg-10',
      threadId: 'mock-th-10',
      subject: 'Your Uber Eats Receipt for Friday Dinner',
      sender: 'receipts@uber.com',
      receivedAtIso: new Date(now - 1 * dayMs).toISOString(),
      cleanBody: 'Thank you for ordering with Uber Eats. 1x Burger Menu. Total paid: 280 CZK.',
    },
  ];
}

async function main() {
  initDb();
  const isMockFlag = process.argv.includes('--mock');
  const days = Number(process.argv.find((a) => !a.startsWith('--') && !isNaN(Number(a)))) || 30;
  const oneMonthAgo = Math.floor(Date.now() / 1000) - days * 24 * 60 * 60;

  console.log('\x1b[1m\x1b[36m========================================================\x1b[0m');
  console.log(`\x1b[1m\x1b[36m   1-MONTH SHIPPING EMAIL EXTRACTION RUNNER (${days} DAYS)   \x1b[0m`);
  console.log('\x1b[1m\x1b[36m========================================================\x1b[0m\n');

  let emails: ParsedEmail[] = [];
  let isLive = false;

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  let tokens = null;
  try {
    tokens = getTokens();
  } catch (err) {
    console.warn('\x1b[33mWarning checking stored tokens:\x1b[0m', err instanceof Error ? err.message : String(err));
  }

  if (!isMockFlag && clientId && clientSecret && tokens) {
    try {
      console.log('Retrieving valid Gmail OAuth token (refreshing automatically if needed)...');
      const token = await getValidAccessToken(clientId, clientSecret);
      console.log(`Querying live Gmail inbox for shipping emails since ${new Date(oneMonthAgo * 1000).toISOString()}...`);
      emails = await fetchUnreadShippingEmails(token, oneMonthAgo, { query: shippingQuery(oneMonthAgo) });
      isLive = true;
      console.log(`\x1b[32mSuccessfully fetched ${emails.length} live email(s) from Gmail!\x1b[0m\n`);
    } catch (err) {
      console.warn(`\x1b[33mWarning: Could not fetch from live Gmail: ${err instanceof Error ? err.message : String(err)}\x1b[0m`);
      console.log('Falling back to 1-month simulated email test suite.\n');
    }
  }

  if (emails.length === 0 && !isLive) {
    if (!tokens) {
      console.log('\x1b[33m[NOTE] No saved OAuth tokens found in tracker.sqlite.\x1b[0m');
      console.log('To connect your live Gmail inbox, run: \x1b[36mnpm run auth\x1b[0m\n');
      console.log('\x1b[32mRunning extraction on 1-month historical test email suite (30-day window):\x1b[0m\n');
    }
    emails = generateMonthMockEmails();
  }

  console.log(`Processing \x1b[1m${emails.length}\x1b[0m email(s)...`);
  console.log('--------------------------------------------------------------------------------');

  let extractedCount = 0;
  const uniqueTracking = new Map<string, { carrier: string | null; merchant: string | null; status: string; url: string | null }>();

  const extracted = await extractEmails(emails);

  for (let i = 0; i < emails.length; i++) {
    const email = emails[i];
    const shipments: ExtractedShipment[] = extracted.get(email.gmailMessageId) ?? [];

    const emailDate = new Date(email.receivedAtIso).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });

    console.log(`\n\x1b[1m[${i + 1}/${emails.length}]\x1b[0m \x1b[90m${emailDate}\x1b[0m - \x1b[1m${email.subject}\x1b[0m`);
    console.log(`    From:            ${email.sender}`);
    console.log(`    Classification:  ${shipments.length > 0 ? '\x1b[32m📦 Shipping Email\x1b[0m' : '\x1b[90m🚫 Not Physical Shipping\x1b[0m'}`);
    if (shipments.length > 0) extractedCount++;

    for (const shipment of shipments) {
      const trackingUrl = getCarrierTrackingUrl(shipment.carrier, shipment.trackingNumber, shipment.orderId);
      if (shipment.trackingNumber) {
        uniqueTracking.set(shipment.trackingNumber, {
          carrier: shipment.carrier ?? null,
          merchant: shipment.merchant ?? null,
          status: shipment.status,
          url: trackingUrl,
        });
      }

      const trackHighlight = shipment.trackingNumber
        ? `\x1b[1m\x1b[36m${shipment.trackingNumber}\x1b[0m`
        : '\x1b[33m(Not yet assigned in this email)\x1b[0m';

      console.log(`    Tracking Number: ${trackHighlight}`);
      console.log(`    Carrier:         \x1b[35m${shipment.carrier ?? 'Unknown'}\x1b[0m`);
      console.log(`    Merchant:        \x1b[33m${shipment.merchant ?? 'Unknown'}\x1b[0m`);
      console.log(`    Status:          \x1b[34m${shipment.status}\x1b[0m`);
      if (shipment.orderId) {
        console.log(`    Order ID:        ${shipment.orderId}`);
      }
      if (shipment.itemSummary) {
        console.log(`    Items:           "${shipment.itemSummary}"`);
      }
      if (trackingUrl) {
        console.log(`    Tracking Link:   \x1b[4m${trackingUrl}\x1b[0m`);
      }
    }
  }

  console.log('\n================================================================================');
  console.log(`\x1b[1m\x1b[32mExtraction Summary:\x1b[0m ${extractedCount} of ${emails.length} emails contained parcel tracking data.`);
  console.log(`\x1b[1m\x1b[32mUnique Parcels Extracted (${uniqueTracking.size}):\x1b[0m`);
  for (const [code, info] of uniqueTracking.entries()) {
    console.log(`  • \x1b[1m\x1b[36m${code}\x1b[0m (${info.carrier ?? 'Unknown Carrier'}) - ${info.merchant ?? 'Merchant'} [${info.status}]`);
    if (info.url) {
      console.log(`    \x1b[4m${info.url}\x1b[0m`);
    }
  }
  console.log('================================================================================\n');

  const db = getDb();
  const processedCount = db.prepare('SELECT COUNT(*) as count FROM processed_emails').get() as { count: number };
  console.log(`Total emails permanently recorded in SQLite processed_emails: ${processedCount.count}`);
}

main().catch((err) => {
  console.error('\x1b[31mError during execution:\x1b[0m', err);
  process.exit(1);
});
