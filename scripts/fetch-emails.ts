import { getValidAccessToken, fetchUnreadShippingEmails } from '../src/gmail.ts';
import { getDb } from '../src/db.ts';

async function main() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.error('\x1b[31mError: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in your .env file.\x1b[0m');
    process.exit(1);
  }

  console.log('Retrieving valid access token from SQLite (refreshing if needed)...');
  const token = await getValidAccessToken(clientId, clientSecret);
  console.log('\x1b[32mActive access token acquired!\x1b[0m');

  // Search emails from the last month (30 days by default, or customizable via CLI argument)
  const days = Number(process.argv[2]) || 30;
  const oneMonthAgo = Math.floor(Date.now() / 1000) - days * 24 * 60 * 60;
  console.log(`Querying Gmail for shipping emails from the last ${days} days (after ${new Date(oneMonthAgo * 1000).toISOString()})...`);

  const emails = await fetchUnreadShippingEmails(token, oneMonthAgo);
  console.log(`\nFound \x1b[36m${emails.length}\x1b[0m unprocessed shipping emails:\n`);

  for (let i = 0; i < emails.length; i++) {
    const email = emails[i];
    console.log(`----------------------------------------`);
    console.log(`[${i + 1}] ID: ${email.gmailMessageId}`);
    console.log(`    Date:    ${email.receivedAtIso}`);
    console.log(`    From:    ${email.sender}`);
    console.log(`    Subject: ${email.subject}`);
    console.log(`    Preview: ${email.cleanBody.slice(0, 200).replace(/\n/g, ' ')}...`);
  }

  const db = getDb();
  const processedCount = db.prepare('SELECT COUNT(*) as count FROM processed_emails').get() as { count: number };
  console.log(`\n----------------------------------------`);
  console.log(`Total emails currently tracked in processed_emails: ${processedCount.count}`);
}

main().catch((err) => {
  console.error('\x1b[31mError during ingestion:\x1b[0m', err.message);
  process.exit(1);
});
