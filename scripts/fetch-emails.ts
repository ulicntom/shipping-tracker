/**
 * `npm run extract:month [days]`: a Gemini dry run. Fetches the unprocessed shipping emails of the
 * last N days (default 30) and prints what extraction makes of them. Writes no packages and marks
 * nothing processed, so it can be re-run after changing the prompt.
 */
import { initDb } from '../src/db.ts';
import { getValidAccessToken, fetchUnreadShippingEmails } from '../src/gmail.ts';
import { extractEmails } from '../src/pipeline.ts';

const days = Number(process.argv[2]) || 30;
const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret || !process.env.GEMINI_API_KEY) {
  console.error('GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GEMINI_API_KEY must be set.');
  process.exit(1);
}

initDb();
const after = Math.floor(Date.now() / 1000) - days * 24 * 60 * 60;
const emails = await fetchUnreadShippingEmails(await getValidAccessToken(clientId, clientSecret), after);
if (emails.length === 0) {
  console.log(`No unprocessed shipping emails in the last ${days} days (processed ones are skipped).`);
  process.exit(0);
}

const { extracted, failed } = await extractEmails(emails);
for (const email of emails) {
  console.log(`\n${email.receivedAtIso.slice(0, 10)}  ${email.subject}\n  from ${email.sender}`);
  const shipments = extracted.get(email.gmailMessageId);
  if (failed.has(email.gmailMessageId)) console.log('  Gemini batch failed');
  else if (!shipments) console.log('  no answer from Gemini');
  else if (shipments.length === 0) console.log('  not shipping');
  else for (const s of shipments) console.log(`  ${JSON.stringify(s)}`);
}
