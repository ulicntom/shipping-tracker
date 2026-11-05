/**
 * Time handling, in one place.
 *
 * Two rules, both of which this app broke before:
 *  1. **Never parse or format in the process timezone.** Render runs in UTC and a dev machine does
 *     not, so anything that leans on the host zone silently stores or shows a different instant
 *     depending on where it ran. 17TRACK sends zone-less wall clocks, which makes this easy to hit.
 *  2. **The dashboard renders in `DISPLAY_TZ`**, so the page reads the same wherever it is served.
 */

/** Zone the dashboard renders in, and the assumed zone of a zone-less carrier timestamp. */
export function displayTz(): string {
  return process.env.DISPLAY_TZ?.trim() || 'Europe/Prague';
}

/** "2026-11-03 08:53" / "2026-11-03T08:53:00" -> parts. Anything else is not a timestamp we know. */
const WALL_CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/;
const GMT_OFFSET_RE = /GMT([+-])(\d{2}):(\d{2})/;
/** A trailing "Z" or "+01:00": the value states its own zone and needs no assumption. */
const HAS_ZONE_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** The zone's UTC offset in ms at a given instant. Asks per instant, so DST is handled. */
function zoneOffsetMs(timeZone: string, atMs: number): number {
  const name =
    new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(new Date(atMs))
      .find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
  // A zero-offset zone formats as bare "GMT"
  const match = GMT_OFFSET_RE.exec(name);
  if (!match) return 0;
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) * 60_000;
}

/**
 * Reads a zone-less wall clock as that time *in `timeZone`*, returning a real instant.
 * Used for carrier events whose zone 17TRACK does not give us.
 */
export function wallClockToIso(value: unknown, timeZone = displayTz()): string | undefined {
  const raw = String(value ?? '').trim();
  // A value that already carries a zone is unambiguous: never second-guess it
  if (HAS_ZONE_RE.test(raw)) {
    const stated = new Date(raw);
    if (!Number.isNaN(stated.getTime())) return stated.toISOString();
  }
  const match = WALL_CLOCK_RE.exec(raw);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second] = match;
  const asIfUtc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second ?? 0));
  // Offset at the wall clock read as UTC, then settled against the instant that produces. One
  // extra pass is all a DST jump needs.
  const settled = asIfUtc - zoneOffsetMs(timeZone, asIfUtc - zoneOffsetMs(timeZone, asIfUtc));
  const date = new Date(settled);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Reads one of 17TRACK's own `F*Time` stamps, which are UTC ("2026-11-05 16:47:03"). */
export function utcStampToIso(value: unknown): string | undefined {
  const match = WALL_CLOCK_RE.exec(String(value ?? '').trim());
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second ?? '00'}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** "05 Nov, 17:27" in the display zone. */
export function formatShortTime(iso?: string | null, timeZone = displayTz()): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-GB', {
    timeZone,
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** "9m ago" / "3h ago" / "2d ago": how fresh a timestamp is, which absolute times hide. */
export function formatAge(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return '';
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const minutes = Math.round((nowMs - then) / 60_000);
  if (minutes < 2) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
