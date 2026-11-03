import { extractWithRegex, extractBatchWithGemini, getCarrierTrackingUrl } from '../src/extractor.ts';
import type { ParsedEmail } from '../src/types.ts';

const SAMPLE_EMAILS: ParsedEmail[] = [
  {
    gmailMessageId: 'sample-ups',
    threadId: 'th-ups',
    subject: 'Your Amazon.com order of "Sony WH-1000XM5 Wireless Headphones" has shipped!',
    sender: 'auto-confirm@amazon.com',
    receivedAtIso: new Date().toISOString(),
    cleanBody: 'Hi Tomas, your order #112-9876543-1234567 has been dispatched with UPS. Tracking number: 1Z9999999999999999. Estimated delivery is Friday.',
  },
  {
    gmailMessageId: 'sample-amazon-tba',
    threadId: 'th-tba',
    subject: 'Out for delivery: Logitech MX Master 3S',
    sender: 'ship-confirm@amazon.com',
    receivedAtIso: new Date().toISOString(),
    cleanBody: 'Order #114-1234567-7654321 is on its way to your door with tracking TBA123456789012 via Amazon Logistics.',
  },
  {
    gmailMessageId: 'sample-packeta',
    threadId: 'th-packeta',
    subject: 'Zásilkovna: Vaše zásilka Z1234567890 je na cestě k vám',
    sender: 'info@zasilkovna.cz',
    receivedAtIso: new Date().toISOString(),
    cleanBody: 'Dobrý den, Vaše zásilka s číslem Z1234567890 od obchodu Alza byla převzata do přepravy a je připravena k vyzvednutí ve výdejním místě.',
  },
  {
    gmailMessageId: 'sample-ppl',
    threadId: 'th-ppl',
    subject: 'PPL: Informace o doručení zásilky 41234567890',
    sender: 'info@ppl.cz',
    receivedAtIso: new Date().toISOString(),
    cleanBody: 'Vážený zákazníku, Vaše zásilka s číslem 41234567890 obsahující Kávovar DeLonghi byla úspěšně doručena.',
  },
  {
    gmailMessageId: 'sample-balikovna',
    threadId: 'th-balikovna',
    subject: 'Balíkovna: Balík DR1234567890C byl připraven k vyzvednutí',
    sender: 'balikovna@cpost.cz',
    receivedAtIso: new Date().toISOString(),
    cleanBody: 'Číslo balíku: DR1234567890C. Zásilka od Kosmas je připravena k vyzvednutí v Balíkovna boxu.',
  },
  {
    gmailMessageId: 'sample-usps',
    threadId: 'th-usps',
    subject: 'Best Buy Delivery Confirmation',
    sender: 'shipping@bestbuy.com',
    receivedAtIso: new Date().toISOString(),
    cleanBody: 'Your package was delivered to your front door. USPS Tracking: 9400111899562549887712. Items: SanDisk 2TB Extreme Portable SSD.',
  },
  {
    gmailMessageId: 'sample-dpd',
    threadId: 'th-dpd',
    subject: 'DPD: Váš balík je na cestě',
    sender: 'dpd@dpd.cz',
    receivedAtIso: new Date().toISOString(),
    cleanBody: 'Číslo balíku: 01234567890123. DPD doručuje Váš balík od CZC.cz: Dell UltraSharp 27 Monitor.',
  },
  {
    gmailMessageId: 'sample-food-noise',
    threadId: 'th-noise-1',
    subject: 'Your Uber Eats Receipt for Friday Dinner',
    sender: 'receipts@uber.com',
    receivedAtIso: new Date().toISOString(),
    cleanBody: 'Thank you for ordering with Uber Eats! 1x Double Cheeseburger, 1x Large French Fries, 1x Coca-Cola Zero.',
  },
  {
    gmailMessageId: 'sample-digital-noise',
    threadId: 'th-noise-2',
    subject: 'Thank you for your Steam purchase!',
    sender: 'noreply@steampowered.com',
    receivedAtIso: new Date().toISOString(),
    cleanBody: 'Your account has been credited with: Cyberpunk 2077: Phantom Liberty. Subtotal: $29.99.',
  },
];

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  let testEmails = SAMPLE_EMAILS;

  // Check for custom inputs
  const customSubjectIdx = args.indexOf('--subject');
  const customBodyIdx = args.indexOf('--body');
  const customSenderIdx = args.indexOf('--sender');

  if (customSubjectIdx !== -1 || customBodyIdx !== -1) {
    const subject = customSubjectIdx !== -1 ? args[customSubjectIdx + 1] ?? '' : 'Test Subject';
    const body = customBodyIdx !== -1 ? args[customBodyIdx + 1] ?? '' : 'Test Body';
    const sender = customSenderIdx !== -1 ? args[customSenderIdx + 1] ?? '' : 'orders@merchant.com';

    testEmails = [
      {
        gmailMessageId: 'custom-test',
        threadId: 'custom-th',
        subject,
        sender,
        receivedAtIso: new Date().toISOString(),
        cleanBody: body,
      },
    ];
  }

  console.log('\x1b[1m\x1b[36m========================================================\x1b[0m');
  console.log('\x1b[1m\x1b[36m             SHIPPING EXTRACTOR TEST SUITE              \x1b[0m');
  console.log('\x1b[1m\x1b[36m========================================================\x1b[0m\n');

  console.log(`Testing \x1b[1m${testEmails.length}\x1b[0m email sample(s)...\n`);

  // 1. Run Regex / Offline Extraction
  console.log('\x1b[1m\x1b[33m--- [1] REGEX & HEURISTIC EXTRACTION RESULTS ---\x1b[0m');
  for (const email of testEmails) {
    const res = extractWithRegex(email);
    const trackingUrl = getCarrierTrackingUrl(res.carrier, res.trackingNumber, res.orderId);

    const isShipIcon = res.isShipping ? '📦 \x1b[32m[SHIPPING]\x1b[0m' : '🚫 \x1b[90m[NOT SHIPPING]\x1b[0m';
    console.log(`\n${isShipIcon} \x1b[1m"${email.subject}"\x1b[0m`);
    console.log(`   From:     \x1b[90m${email.sender}\x1b[0m`);
    if (res.isShipping) {
      console.log(`   Merchant: \x1b[33m${res.merchant ?? 'N/A'}\x1b[0m | Carrier: \x1b[35m${res.carrier ?? 'N/A'}\x1b[0m`);
      console.log(`   Tracking: \x1b[36m${res.trackingNumber ?? 'None'}\x1b[0m | Order ID: \x1b[36m${res.orderId ?? 'None'}\x1b[0m`);
      console.log(`   Status:   \x1b[34m${res.status}\x1b[0m | Items: "${res.itemSummary ?? 'N/A'}"`);
      if (trackingUrl) {
        console.log(`   URL:      \x1b[4m${trackingUrl}\x1b[0m`);
      }
    }
  }

  // 2. Run Gemini 2.5 Flash Batch Extraction (if key present)
  const geminiKey = process.env.GEMINI_API_KEY;
  console.log('\n\x1b[1m\x1b[33m--- [2] GEMINI 2.5 FLASH BATCH EXTRACTION ---\x1b[0m');

  if (!geminiKey) {
    console.log('\x1b[90m[INFO] GEMINI_API_KEY is not set in environment or .env.');
    console.log('To test live Gemini AI extraction with schema enforcement:');
    console.log('  export GEMINI_API_KEY="AIzaSy..."');
    console.log('  or add GEMINI_API_KEY=your_key to .env\x1b[0m\n');
    return;
  }

  try {
    console.log(`\x1b[32m[INFO] GEMINI_API_KEY detected. Sending batch of ${testEmails.length} emails to Gemini...\x1b[0m`);
    const startTime = Date.now();
    const batchMap = await extractBatchWithGemini(testEmails, geminiKey);
    const durationMs = Date.now() - startTime;

    console.log(`\x1b[32m[SUCCESS] Batch extraction completed in ${durationMs}ms!\x1b[0m\n`);

    for (const email of testEmails) {
      const result = batchMap.get(email.gmailMessageId);
      if (!result) {
        console.log(`⚠️  No result returned for ${email.gmailMessageId}`);
        continue;
      }

      const isShipIcon = result.isShipping ? '🤖📦 \x1b[32m[SHIPPING]\x1b[0m' : '🤖🚫 \x1b[90m[NOT SHIPPING]\x1b[0m';
      console.log(`${isShipIcon} \x1b[1m"${email.subject}"\x1b[0m`);

      if (result.isShipping && result.shipments.length > 0) {
        for (const [idx, s] of result.shipments.entries()) {
          const url = getCarrierTrackingUrl(s.carrier, s.trackingNumber, s.orderId);
          console.log(`   Shipment #${idx + 1}:`);
          console.log(`     Merchant: \x1b[33m${s.merchant ?? 'N/A'}\x1b[0m | Carrier: \x1b[35m${s.carrier ?? 'N/A'}\x1b[0m`);
          console.log(`     Tracking: \x1b[36m${s.trackingNumber ?? 'None'}\x1b[0m | Order ID: \x1b[36m${s.orderId ?? 'None'}\x1b[0m`);
          console.log(`     Status:   \x1b[34m${s.status}\x1b[0m | Items: "${s.itemSummary ?? 'N/A'}"`);
          if (url) {
            console.log(`     URL:      \x1b[4m${url}\x1b[0m`);
          }
        }
      } else if (result.isShipping) {
        console.log(`   (Flagged as shipping but 0 shipment objects extracted)`);
      }
      console.log('');
    }
  } catch (err) {
    console.error(`\x1b[31m[ERROR] Gemini batch extraction failed:\x1b[0m`, err);
  }
}

run();
