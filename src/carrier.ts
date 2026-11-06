import crypto from 'node:crypto';
import { utcStampToIso, wallClockToIso } from './time.ts';
import type { CarrierWebhookUpdate, PackageRecord, PackageStatus, TrackingCheckpoint } from './types.ts';
import {
  applyCarrierUpdate,
  addAlternateTracking,
  setPackageMisc,
  getAllPackages,
  getPackageById,
  getPackageByAlternateTracking,
  getPackageByTracking,
  getTrackedPackages,
  hasPackageWithTracking,
  insertFromCarrier,
  linkSameParcel,
  mergeSameOrderPackages,
  markMiscByTracking,
  markMiscPinnedByTracking,
} from './db.ts';

/**
 * Client for the free 17TRACK consumer ("buyer") account at buyer.17track.net.
 * Login: user.17track.net sign-in with an RSA-encrypted password → session cookies.
 * Calls: POST buyer.17track.net/orderapi/call with { method, param }.
 */

const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0Y5iQN3VNofXPtZXYZe9
75ojD+Gb+yPBrlrKj2t4XvYHE+pYmFzGPTvDmB3t1OfHujdgBVc3VJBSFsHezm4kz
4iqIChHLKeFvuux+i/Uq+zo1QdC72qteUMHF925qPLe3xU/QJj6BFR9mA4VrUwXt8
eWI58ozizBH31PclxiPNT+yYYXRUV3QJvbZ+FJGL3gYUu1k44WILQzDZfBJMRf+My
LHZew6+XtYB8E2+PXc/R7TtLPcMDsPvARrAJMhu5b+yfwJM1zOFChAz3U1w0Zkj1y
VJQaa/aktmfd0KyFkU2M0xNpPIIcQkywUGCMZEmJkEIyyV/I+H/NvQ+qqU5llwIDAQAB
-----END PUBLIC KEY-----`;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
/** AddTrackNo result code meaning "already in your list". */
const ALREADY_ADDED = -11010101;
const MAX_CHECKPOINTS = 6;

let cachedCookies: string[] | null = null;
let lastLoginTimeMs = 0;

export function reset17TrackBuyerSession(): void {
  cachedCookies = null;
  lastLoginTimeMs = 0;
}

export function rsaEncryptPassword(password: string): string {
  return crypto
    .publicEncrypt({ key: PUBLIC_KEY_PEM, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(password, 'utf-8'))
    .toString('base64');
}

/**
 * 17TRACK carrier codes (FFirstCarrier / FFirstCarrierOptions / FSecondCarrier) for carriers we see.
 * Full list: https://res.17track.net/asset/carrier/info/carrier.en.js. Unknown codes leave the carrier as is.
 */
const CARRIER_NAMES: Record<number, string> = {
  1161: 'Austrian Post',
  3011: 'China Post',
  3013: 'China EMS',
  3221: 'Czech Post',
  7041: 'DHL Paket',
  7044: 'Deutsche Post',
  8051: 'Magyar Posta',
  11031: 'Royal Mail',
  14044: 'PostNL',
  16081: 'Poland Post',
  19141: 'Slovakia Post',
  21051: 'USPS',
  100001: 'DHL Express',
  100002: 'UPS',
  100003: 'FedEx',
  100005: 'GLS',
  100006: 'Aramex',
  100010: 'DPD (UK)',
  100012: 'SF Express',
  100018: 'Hermes',
  100029: 'Asendia',
  100043: 'InPost',
  100132: 'Packeta',
  100141: 'Geis',
  100176: 'PPL',
  100281: 'GLS',
  100355: 'WEDO',
  100419: 'Zásilkovna',
  100483: 'DPD',
  101451: 'Temu',
  190008: 'YunExpress',
  190012: 'Yanwen',
  190072: 'SUNYOU',
  190094: '4PX',
  190271: 'Cainiao',
  190625: 'AliExpress',
};

/** "First → Last-mile" carrier label from 17TRACK's numeric codes; undefined when neither is known. */
export function carrierLabel(first: unknown, second: unknown): string | undefined {
  const names = [first, second]
    .map((code) => CARRIER_NAMES[Number(code)])
    .filter((name): name is string => Boolean(name));
  const unique = [...new Set(names)];
  return unique.length > 0 ? unique.join(' → ') : undefined;
}

/**
 * Maps 17TRACK's numeric FPackageState (or a status string) to our status.
 * 0 Not found · 10 In transit · 20 Expired · 30 Pick up / out for delivery · 35 Undelivered (failed attempt)
 * · 40 Delivered · 50 Alert. Labels come from 17TRACK's own enum (res.17track.net enum.en.js).
 */
export function map17TrackStatus(tag: unknown): PackageStatus {
  if (typeof tag === 'number') {
    switch (tag) {
      case 40:
        return 'delivered';
      case 30:
        return 'out_for_delivery';
      case 20:
      case 35:
      case 50:
        return 'exception';
      default:
        return 'shipped';
    }
  }
  const s = String(tag ?? '').toLowerCase();
  if (s.includes('deliver') && !s.includes('undeliver') && !s.includes('out')) return 'delivered';
  if (s.includes('out') || s.includes('pickup') || s.includes('ready')) return 'out_for_delivery';
  if (s.includes('alert') || s.includes('exception') || s.includes('expired') || s.includes('undeliver')) return 'exception';
  return 'shipped';
}

/**
 * 17TRACK remark ("memo") for a code: `[Merchant] Item {order}`, optionally with a trailing tag.
 * It is the only per-code storage outside our DB, so a cold start reads merchant, item and order
 * back from it (parseRemark). Tags: `[moved to X]` (an earlier code of package X), `[part of X]`
 * (a code linked to package X by "Same parcel as…", still tracked) and `[misc]` (an archived Misc
 * order, restored as Misc instead of delivered). Max 200 chars, single line.
 */
function buildRemark(
  pkg: { merchant?: string | null; itemSummary?: string | null; orderId?: string | null },
  tag?: string
): string {
  const oneLine = (v?: string | null) => (v || '').replace(/[\r\n\t]+/g, ' ').trim();
  // Brackets/braces are the remark's own delimiters, so they can't appear inside the parts
  const merchant = oneLine(pkg.merchant).replace(/\[/g, '(').replace(/\]/g, ')');
  const summary = oneLine(pkg.itemSummary);
  const order = oneLine(pkg.orderId).replace(/[{}]/g, '');
  const orderPart = order ? ` {${order}}` : '';
  const tagPart = tag ? ` [${tag}]` : '';

  let base = [merchant ? `[${merchant}]` : '', summary].filter(Boolean).join(' ');
  const room = 200 - orderPart.length - tagPart.length;
  if (base.length > room) base = base.slice(0, Math.max(0, room - 3)).trimEnd() + '...';
  return (base + orderPart + tagPart).trim();
}

/**
 * A linked code's remark: its package's merchant and items (no order, so a cold start can't merge
 * it by order) and the package's main code, so a cold start links it again.
 */
function linkedRemark(pkg: { parentId?: number | null }): string | null {
  const parent = pkg.parentId ? getPackageById(pkg.parentId) : null;
  return parent?.trackingNumber ? buildRemark({ merchant: parent.merchant, itemSummary: parent.itemSummary }, `part of ${parent.trackingNumber}`) : null;
}

export function format17TrackRemark(pkg: {
  merchant?: string | null;
  itemSummary?: string | null;
  orderId?: string | null;
  miscPinned?: boolean | null;
  parentId?: number | null;
}): string {
  const linked = linkedRemark(pkg);
  if (linked) return linked;
  // A hand-made Manual order keeps the "[misc]" tag, so a cold start restores it as Manual rather
  // than as an Active shipment: the database is wiped on every deploy and remarks are the only
  // per-code state that survives one.
  return buildRemark(pkg, pkg.miscPinned ? 'misc' : undefined);
}

const REMARK_TAG = /\s*\[(moved to ([A-Za-z0-9]+)|misc|part of ([A-Za-z0-9]+))\]\s*$/;

function formatAlternateRemark(pkg: PackageRecord): string {
  return buildRemark(pkg, `moved to ${pkg.trackingNumber}`);
}

/** Remark for a code archived because its package needs no more tracking. */
function formatRetiredRemark(pkg: PackageRecord): string {
  return linkedRemark(pkg) ?? buildRemark(pkg, pkg.status === 'delivered' ? undefined : 'misc');
}

/** The main code an archived earlier code points to, from its "[moved to X]" remark. */
function movedToTracking(remark: unknown): string | null {
  return String(remark || '').match(REMARK_TAG)?.[2] ?? null;
}

/** The package's main code a linked code belongs to, from its "[part of X]" remark. */
function partOfTracking(remark: unknown): string | null {
  return String(remark || '').match(REMARK_TAG)?.[3] ?? null;
}

function isMiscRemark(remark: unknown): boolean {
  return String(remark || '').match(REMARK_TAG)?.[1] === 'misc';
}

function parseRemark(remark: unknown): { merchant: string | null; itemSummary: string | null; orderId: string | null } {
  let str = String(remark || '').replace(REMARK_TAG, '').trim();
  let orderId: string | null = null;
  // "{order}" (current format) or a trailing "Order #123" (labels from before the order marker)
  const order = str.match(/\s*\{([^{}]+)\}$/) ?? str.match(/(?:^|\s)Order #(\S+)$/);
  if (order) {
    orderId = order[1].trim();
    str = str.slice(0, order.index).trim();
  }
  const match = str.match(/^\[([^\]]+)\]\s*(.*)$/);
  if (match) return { merchant: match[1].trim(), itemSummary: match[2].trim() || null, orderId };
  return { merchant: null, itemSummary: str || null, orderId };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export async function login17TrackBuyer(email: string, pass: string): Promise<string[]> {
  const res = await fetch('https://user.17track.net/user-api/v1/sign-in-by-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
    body: JSON.stringify({ account: email.trim(), password: rsaEncryptPassword(pass), source: 0 }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw new Error(`17TRACK sign-in HTTP error ${res.status}`);
  }

  const data = (await res.json()) as { code: number; hint?: string };
  if (data.code !== 0 && data.code !== 200) {
    const errorMsg = data.code === -2 ? 'Parameter is incorrect' : (data.hint ?? `code ${data.code}`);
    throw new Error(`17TRACK sign-in failed (code: ${data.code}, hint: ${errorMsg})`);
  }

  const setCookies = res.headers.getSetCookie?.() ?? [];
  if (setCookies.length === 0) {
    const raw = res.headers.get('set-cookie');
    if (raw) setCookies.push(raw);
  }

  cachedCookies = setCookies;
  lastLoginTimeMs = Date.now();
  return setCookies;
}

function credentials(): { email: string; pass: string } | null {
  const email = process.env.SEVENTEENTRACK_EMAIL;
  const pass = process.env.SEVENTEENTRACK_PASSWORD;
  return email && pass ? { email, pass } : null;
}

async function ensureSession(): Promise<string[]> {
  if (!cachedCookies || Date.now() - lastLoginTimeMs > SESSION_TTL_MS) {
    const creds = credentials();
    if (!creds) throw new Error('SEVENTEENTRACK_EMAIL and SEVENTEENTRACK_PASSWORD must be set.');
    await login17TrackBuyer(creds.email, creds.pass);
  }
  return cachedCookies!;
}

interface OrderApiResponse {
  Code: number;
  Message?: string;
  Json?: any;
}

export async function call17TrackBuyerOrderApi(
  method: string,
  param: Record<string, unknown>,
  cookies: string[]
): Promise<OrderApiResponse> {
  const cookieHeader = cookies.map((c) => c.split(';')[0]).join('; ');
  const csrfToken = cookies.find((c) => c.includes('csrf_token='))?.match(/csrf_token=([^;]+)/)?.[1];
  const res = await fetch('https://buyer.17track.net/orderapi/call', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      Cookie: cookieHeader,
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    },
    body: JSON.stringify({ version: '1.0', method, param, sourcetype: 0 }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw new Error(`17TRACK OrderApi ${method} failed with HTTP ${res.status}`);
  }
  return res.json() as Promise<OrderApiResponse>;
}

// ---------------------------------------------------------------------------
// Account operations
// ---------------------------------------------------------------------------

/** A 17TRACK event: z = text, a = local time without zone, c/d = location, dd = time with zone offset. */
interface TrackEvent {
  z?: string;
  a?: string;
  c?: string;
  d?: string;
  dd?: { d?: string; t?: string; tz?: string | null };
}

/** One entry of the GetTrackInfoList response (only the fields we use). */
interface TrackItem {
  FTrackInfoId?: string | number;
  /** When the code was added to the account, e.g. "2026-11-03 17:43:06". UTC. */
  FCreateTime?: string;
  /**
   * When 17TRACK last finished querying the carrier ("Tracked" in their web app), UTC. This is the
   * real freshness of everything else in the item: 17TRACK re-queries on its own schedule (observed
   * roughly every 4 hours), and our reads do not trigger it, so our data can never be fresher.
   */
  FCompleteUpdate?: string;
  FTrackNo?: string;
  FRemark?: string;
  FPackageState?: number;
  /** 0 = invalid (17TRACK can't track it, e.g. carrier not detected), 2 = tracked, 3 = timed out. */
  FTrackStateType?: number;
  FFirstCarrier?: number;
  FSecondCarrier?: number;
  FLastEvent?: string | TrackEvent;
  FCheckpoints?: TrackEvent[];
}

function trackNo(item: TrackItem): string {
  return String(item.FTrackNo ?? '').trim();
}

function trackInfoId(item: TrackItem): string | undefined {
  return item.FTrackInfoId ? String(item.FTrackInfoId) : undefined;
}

/**
 * How long a code may sit as invalid before we believe it: 17TRACK can list a brand-new number as
 * "not found" until the carrier's first scan. Generous enough that the unknown timezone of
 * FCreateTime doesn't matter.
 */
const INVALID_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

/** Invalid, and has been for longer than the grace period (an unparseable add time counts as old). */
function isConfirmedInvalid(item: TrackItem, now = Date.now()): boolean {
  if (trackState(item) !== 'invalid') return false;
  const addedIso = utcStampToIso(item.FCreateTime);
  const added = addedIso ? Date.parse(addedIso) : NaN;
  return Number.isNaN(added) || now - added >= INVALID_GRACE_MS;
}

/**
 * Whether 17TRACK has a usable result for an item, mirroring the buyer web app:
 * - invalid: FTrackStateType 0 (17TRACK can't track the number);
 * - searching: tracked but no FPackageState yet (just added, still querying the carrier);
 * - tracked: everything else.
 */
export function trackState(item: TrackItem): 'invalid' | 'searching' | 'tracked' {
  if (item.FTrackStateType === 0) return 'invalid';
  if (item.FPackageState === undefined || item.FPackageState === null) return 'searching';
  return 'tracked';
}

/** Lists every tracked number in the account, following pages until a short page. */
async function listTracks(cookies: string[], archived: boolean): Promise<TrackItem[]> {
  const all: TrackItem[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await call17TrackBuyerOrderApi('GetTrackInfoList', { IsArchived: archived, Page: page, PerPage: PAGE_SIZE }, cookies);
    // An expired session or a rate limit answers HTTP 200 with a non-zero code and no Json. Reading
    // that as an empty account would move every tracked package to Misc, so fail the sync instead.
    if (res.Code !== 0) {
      throw new Error(
        `17TRACK GetTrackInfoList (archived=${archived}, page ${page}) returned code ${res.Code}${res.Message ? `: ${res.Message}` : ''}`
      );
    }
    const parsed = typeof res.Json === 'string' ? JSON.parse(res.Json) : res.Json;
    const items: TrackItem[] = Array.isArray(parsed) ? parsed : [];
    all.push(...items);
    if (items.length < PAGE_SIZE) break;
  }
  return all;
}

/** Adds a number to the account. Returns the new TrackInfoId when 17TRACK reports one. */
async function addTrack(cookies: string[], num: string): Promise<{ ok: boolean; trackInfoId?: string; message?: string }> {
  const res = await call17TrackBuyerOrderApi('AddTrackNo', { TrackNos: [num] }, cookies);
  const ok = res.Code === 0 || res.Code === ALREADY_ADDED;
  const id = res.Json?.Items?.[0]?.FTrackInfoId;
  return { ok, trackInfoId: id ? String(id) : undefined, message: res.Message || `code ${res.Code}` };
}

async function setRemark(cookies: string[], trackInfoId: string, remark: string): Promise<boolean> {
  const res = await call17TrackBuyerOrderApi('SetTrackRemark', { TrackInfoId: trackInfoId, Remark: remark.slice(0, 200) }, cookies);
  return res.Code === 0;
}

async function archive(cookies: string[], trackInfoId: string): Promise<void> {
  await call17TrackBuyerOrderApi('SetTrackArchived', { TrackInfoIds: [trackInfoId] }, cookies);
}

function toIso(value: unknown): string | undefined {
  if (!value) return undefined;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * Event time. `dd` carries the event location's offset and is used whenever it has one.
 *
 * `dd.tz` is genuinely sometimes `null` (seen on PostNL), and `a` never has a zone, so for those
 * events 17TRACK simply does not tell us the offset. We read the wall clock as DISPLAY_TZ: a guess,
 * but a deterministic one. Parsing it with `new Date()` instead would read it in the *process* zone,
 * which stored the same event an hour apart on Render (UTC) and on a CET machine.
 */
function eventTimeIso(ev: TrackEvent): string | undefined {
  const dd = ev.dd;
  if (dd?.d && dd.t && dd.tz && /^[+-]\d{2}:\d{2}$/.test(dd.tz)) {
    const zoned = toIso(`${dd.d}T${dd.t}${dd.tz}`);
    if (zoned) return zoned;
  }
  return wallClockToIso(ev.a ?? (dd?.d && dd.t ? `${dd.d}T${dd.t}` : undefined));
}

/**
 * Converts a 17TRACK list entry into a status update for SQLite.
 * `archived` marks entries from the archived list. This app only archives packages it already considers
 * delivered (17TRACK state 40 in sync, or delivered in SQLite on import), so archived means delivered even
 * when 17TRACK itself never tracked the number.
 */
export function parseTrackItem(item: TrackItem, options: { archived?: boolean } = {}): CarrierWebhookUpdate {
  const checkpoints: TrackingCheckpoint[] = [];
  let lastEventText: string | undefined;
  let latestLocation: string | undefined;
  let lastEventTimeIso: string | undefined;

  if (item.FLastEvent) {
    try {
      const ev: TrackEvent = typeof item.FLastEvent === 'string' ? JSON.parse(item.FLastEvent) : item.FLastEvent;
      lastEventText = ev.z ? String(ev.z).trim() : undefined;
      latestLocation = [ev.c, ev.d].filter(Boolean).join(', ') || undefined;
      lastEventTimeIso = eventTimeIso(ev);
      if (lastEventText) {
        checkpoints.push({ timeIso: lastEventTimeIso || new Date().toISOString(), description: lastEventText, location: latestLocation });
      }
    } catch {
      // Malformed event JSON: keep the status, skip the event
    }
  }

  for (const cp of (item.FCheckpoints ?? []).slice(0, MAX_CHECKPOINTS)) {
    const description = String(cp.z ?? '').trim();
    if (description) {
      checkpoints.push({
        timeIso: eventTimeIso(cp) ?? '',
        description,
        location: [cp.c, cp.d].filter(Boolean).join(', ') || undefined,
      });
    }
  }

  let status = map17TrackStatus(item.FPackageState);
  // Timed out without a delivery: 17TRACK flags it as overdue
  if (item.FTrackStateType === 3 && status !== 'delivered') status = 'exception';
  if (options.archived) status = 'delivered';

  return {
    trackingNumber: trackNo(item),
    carrier: carrierLabel(item.FFirstCarrier, item.FSecondCarrier),
    status,
    lastEventText,
    latestLocation,
    lastEventTimeIso,
    eventsJson: checkpoints.length > 0 ? JSON.stringify(checkpoints) : undefined,
    updatedAtIso: lastEventTimeIso || new Date().toISOString(),
    carrierCheckedAtIso: utcStampToIso(item.FCompleteUpdate),
  };
}

/**
 * Makes a code's 17TRACK remark match what we know about the package ("[Merchant] Item"), so the
 * 17TRACK app shows it and a cold-start rehydration can restore merchant and item.
 */
async function syncRemark(cookies: string[], trackInfoId: string | undefined, currentRemark: unknown, desired: string): Promise<void> {
  if (!trackInfoId || !desired || String(currentRemark ?? '') === desired) return;
  await setRemark(cookies, trackInfoId, desired).catch(() => false);
}

/** Archives an item to free its active slot. Best effort: the next sync tries again. */
async function archiveQuietly(cookies: string[], item: TrackItem): Promise<void> {
  const id = trackInfoId(item);
  if (id) await archive(cookies, id).catch(() => {});
}

/** A code that needs no more tracking: bring its remark up to date, then archive it. */
async function retire(cookies: string[], item: TrackItem, remark: string): Promise<void> {
  await syncRemark(cookies, trackInfoId(item), item.FRemark, remark);
  await archiveQuietly(cookies, item);
}

/**
 * Keeps remarks of archived codes current: earlier codes get "[moved to X]" (so a cold start re-links
 * them), retired codes get their delivered/[misc] remark. Active codes are handled in the main loop.
 */
async function labelArchivedAlternates(cookies: string[]): Promise<void> {
  for (const item of await listTracks(cookies, true)) {
    const num = trackNo(item);
    const id = trackInfoId(item);
    if (!num || !id) continue;
    const owner = getPackageByAlternateTracking(num);
    if (owner) {
      await syncRemark(cookies, id, item.FRemark, formatAlternateRemark(owner));
      continue;
    }
    // Keep a retired code's remark current (e.g. a Misc order later marked delivered), so a cold
    // start restores the right status
    const pkg = getPackageByTracking(num);
    if (pkg && (pkg.status === 'delivered' || pkg.isMisc)) {
      await syncRemark(cookies, id, item.FRemark, formatRetiredRemark(pkg));
    }
  }
}

/** Adds the codes the account doesn't list yet. A code 17TRACK refuses moves its package to Misc. */
async function registerMissing(cookies: string[], trackingNumbers: string[], listed: Set<string>): Promise<void> {
  for (const num of trackingNumbers) {
    if (listed.has(num)) continue;
    try {
      const added = await addTrack(cookies, num);
      if (added.ok) {
        console.log(`[17TRACK] Added package ${num} to tracking list`);
        // If 17TRACK returned no ID, the remark is set on the next sync once the code is listed
        const pkg = getPackageByTracking(num);
        if (pkg) await syncRemark(cookies, added.trackInfoId, '', format17TrackRemark(pkg));
      } else {
        console.warn(`[17TRACK] 17TRACK could not track ${num} (${added.message}): moving to Misc`);
        markMiscByTracking(num);
      }
    } catch (err) {
      console.warn(`[17TRACK] Could not add ${num}:`, err instanceof Error ? err.message : String(err));
    }
  }
}

function isParentDelivered(pkg: PackageRecord): boolean {
  return Boolean(pkg.parentId && getPackageById(pkg.parentId)?.status === 'delivered');
}

/**
 * Handles one item of the active list and returns its status update, if it has one. `requested`
 * holds the main codes of active packages; a Misc order promoted back to Active here joins it.
 */
async function syncListedItem(
  cookies: string[],
  item: TrackItem,
  requested: Set<string>
): Promise<CarrierWebhookUpdate | null> {
  const num = trackNo(item);
  if (!num) return null;
  const state = trackState(item);

  if (!requested.has(num)) {
    // An earlier code of a package (e.g. the export leg after a handover): label it with the live
    // code so a cold-start rehydration can re-link it, then archive it so it stops reporting status
    const owner = getPackageByAlternateTracking(num);
    if (owner) {
      await retire(cookies, item, formatAlternateRemark(owner));
      return null;
    }

    const pkg = getPackageByTracking(num);
    if (pkg?.isMisc && !pkg.miscPinned && pkg.status !== 'delivered' && state === 'tracked') {
      // A Misc order whose code 17TRACK can track after all (e.g. the carrier scanned it)
      setPackageMisc(pkg.id!, false);
      requested.add(num);
      console.log(`[17TRACK] ${num} is trackable now: moving back to Active`);
    } else if (pkg && (pkg.status === 'delivered' || (pkg.isMisc && isConfirmedInvalid(item)) || isParentDelivered(pkg))) {
      // Needs no more tracking (delivered, a confirmed-untrackable Misc order, or a linked code of a
      // delivered package): free the active slot. This includes "Not found" codes, which never
      // report delivered themselves.
      await retire(cookies, item, formatRetiredRemark(pkg));
      return null;
    }
  }

  if (state === 'invalid') {
    // Only a package's main code moves it, and only once 17TRACK has had time to find it
    if (requested.has(num) && isConfirmedInvalid(item) && markMiscByTracking(num)) {
      console.warn(`[17TRACK] 17TRACK still cannot track ${num} (invalid, carrier not detected): moving to Misc`);
    }
    return null;
  }

  if (requested.has(num)) {
    const pkg = getPackageByTracking(num);
    if (pkg) await syncRemark(cookies, trackInfoId(item), item.FRemark, format17TrackRemark(pkg));
  }
  if (state === 'searching') return null;

  const update = parseTrackItem(item);
  if (update.status === 'delivered') await archiveQuietly(cookies, item);
  return update;
}

/**
 * Registers any missing tracking numbers, returns status updates for everything in the active list,
 * and archives delivered items so the free account stays under its slot limit.
 * Numbers 17TRACK refuses to add, or lists as invalid, are moved to Misc. Items still being searched
 * produce no update, so a package keeps its current status until 17TRACK has a result.
 */
export async function sync17TrackBuyer(trackingNumbers: string[]): Promise<CarrierWebhookUpdate[]> {
  const cookies = await ensureSession();
  const items = await listTracks(cookies, false);
  await registerMissing(cookies, trackingNumbers, new Set(items.map(trackNo)));

  const requested = new Set(trackingNumbers);
  const updates: CarrierWebhookUpdate[] = [];
  for (const item of items) {
    const update = await syncListedItem(cookies, item, requested);
    if (update) updates.push(update);
  }

  try {
    await labelArchivedAlternates(cookies);
  } catch (err) {
    console.warn('[17TRACK] Could not label archived alternate codes:', err instanceof Error ? err.message : String(err));
  }
  return updates;
}

/** Pulls live statuses for all active tracked packages from 17TRACK into SQLite. */
export async function syncCarrierStatuses(): Promise<{ checked: number; updated: number; error?: string }> {
  const codes = getTrackedPackages()
    .map((p) => (p.trackingNumber ?? '').trim())
    .filter(Boolean);
  // Delivered and Misc packages still need a pass to archive their codes in 17TRACK
  if (!getAllPackages().some((p) => p.trackingNumber)) {
    return { checked: 0, updated: 0 };
  }

  if (!credentials()) {
    const error = 'No 17TRACK credentials configured (set SEVENTEENTRACK_EMAIL and SEVENTEENTRACK_PASSWORD in .env).';
    console.info(`[CARRIER] ${error}`);
    return { checked: codes.length, updated: 0, error };
  }

  let updates: CarrierWebhookUpdate[] = [];
  try {
    updates = await sync17TrackBuyer(codes);
  } catch (err) {
    // The sync goes on (emails are already reconciled), but the caller must not report success
    const error = err instanceof Error ? err.message : String(err);
    console.warn('[17TRACK] Consumer account sync failed:', error);
    return { checked: codes.length, updated: 0, error };
  }

  let changed = 0;
  let unchanged = 0;
  for (const update of updates) {
    const result = applyCarrierUpdate(update);
    if (result === 'changed') changed++;
    else if (result === 'unchanged') unchanged++;
  }

  // "unchanged" is the normal quiet case, and also what a stale 17TRACK snapshot looks like:
  // 17TRACK only re-queries the carrier on its own schedule, so our data can never be fresher.
  if (updates.length > 0) {
    console.log(`[17TRACK] ${updates.length} codes reported: ${changed} changed, ${unchanged} unchanged.`);
  }
  return { checked: codes.length, updated: changed };
}

export interface Import17TrackResult {
  total: number;
  registered: number;
  remarksUpdated: number;
  archived: number;
  skipped: number;
  errors: string[];
}

/**
 * Pushes SQLite packages into the 17TRACK account: registers missing numbers, sets
 * "[Merchant] Item" remarks, and archives delivered ones. Used by the dashboard's 17TRACK button
 * and `npm run import:17track`.
 */
export async function importDbPackagesTo17Track(
  options: { includeDelivered?: boolean } = { includeDelivered: true }
): Promise<Import17TrackResult> {
  if (!credentials()) {
    throw new Error('SEVENTEENTRACK_EMAIL and SEVENTEENTRACK_PASSWORD are required to import into 17TRACK.');
  }

  const packages: PackageRecord[] = getTrackedPackages({ includeDelivered: options.includeDelivered ?? true });
  const result: Import17TrackResult = { total: packages.length, registered: 0, remarksUpdated: 0, archived: 0, skipped: 0, errors: [] };
  if (packages.length === 0) return result;

  const cookies = await ensureSession();
  const account = new Map<string, { trackInfoId: string; remark?: string; archived: boolean }>();
  const remember = (item: TrackItem, archived: boolean) => {
    const num = trackNo(item);
    if (num && !account.has(num)) {
      account.set(num, { trackInfoId: trackInfoId(item) ?? '', remark: item.FRemark, archived });
    }
  };
  (await listTracks(cookies, false)).forEach((item) => remember(item, false));
  try {
    (await listTracks(cookies, true)).forEach((item) => remember(item, true));
  } catch {
    // Archived list is only used to avoid re-archiving; safe to skip
  }

  for (const pkg of packages) {
    const num = (pkg.trackingNumber ?? '').trim();
    if (!num) {
      result.skipped++;
      continue;
    }

    let entry = account.get(num);
    if (!entry?.trackInfoId) {
      try {
        const added = await addTrack(cookies, num);
        if (!added.ok) {
          result.errors.push(`Failed to register ${num}: ${added.message}`);
        } else {
          result.registered++;
          console.log(`[17TRACK IMPORT] Registered ${num} (${pkg.merchant || 'Unknown'})`);
          if (!added.trackInfoId) {
            // Some responses omit the new ID; look it up in the refreshed list
            const relisted = (await listTracks(cookies, false)).find((it) => trackNo(it) === num);
            if (relisted) remember(relisted, false);
          }
          entry = account.get(num) ?? (added.trackInfoId ? { trackInfoId: added.trackInfoId, archived: false } : undefined);
        }
      } catch (err) {
        result.errors.push(`Add ${num} error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!entry?.trackInfoId) continue;

    const remark = format17TrackRemark(pkg);
    if (remark && entry.remark !== remark) {
      try {
        if (await setRemark(cookies, entry.trackInfoId, remark)) {
          result.remarksUpdated++;
          console.log(`[17TRACK IMPORT] Set remark on ${num}: "${remark}"`);
        }
      } catch (err) {
        result.errors.push(`Remark ${num} error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (pkg.status === 'delivered' && !entry.archived) {
      try {
        await archive(cookies, entry.trackInfoId);
        result.archived++;
        console.log(`[17TRACK IMPORT] Archived delivered package ${num}`);
      } catch (err) {
        result.errors.push(`Archive ${num} error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return result;
}

/**
 * Cold start on an empty database (e.g. Render free tier): rebuilds packages from the 17TRACK
 * account, taking merchant and items from the "[Merchant] Item" remark.
 */
export async function rehydrateFrom17Track(): Promise<{ rehydrated: number }> {
  if (!credentials()) return { rehydrated: 0 };

  try {
    const cookies = await ensureSession();
    const active = (await listTracks(cookies, false)).map((item) => ({ item, archived: false }));
    let archived: Array<{ item: TrackItem; archived: boolean }> = [];
    try {
      archived = (await listTracks(cookies, true)).map((item) => ({ item, archived: true }));
    } catch {
      // Active packages are enough to recover from
    }

    let rehydrated = 0;
    const alternates: Array<{ alternate: string; primary: string }> = [];
    const links: Array<{ linked: string; main: string }> = [];
    for (const { item, archived: isArchived } of [...active, ...archived]) {
      if (!trackNo(item)) continue;
      const movedTo = movedToTracking(item.FRemark);
      if (movedTo) {
        alternates.push({ alternate: trackNo(item), primary: movedTo });
        continue;
      }
      const partOf = partOfTracking(item.FRemark);
      if (partOf) links.push({ linked: trackNo(item), main: partOf });
      // "[misc]" means Manual: archived by us as a Misc order (never delivered), or still active
      // because the user moved a perfectly trackable parcel to Manual by hand
      const taggedMisc = isMiscRemark(item.FRemark);
      const archivedMisc = isArchived && taggedMisc;
      const update = parseTrackItem(item, { archived: isArchived && !archivedMisc });
      if (archivedMisc) update.status = 'ordered';
      const state = trackState(item);
      if (hasPackageWithTracking(update.trackingNumber)) {
        // An item without a 17TRACK result carries no status worth applying
        if ((isArchived && !archivedMisc) || state === 'tracked') applyCarrierUpdate(update);
      } else {
        insertFromCarrier(update, parseRemark(item.FRemark));
        if (taggedMisc) markMiscPinnedByTracking(update.trackingNumber);
        else if (!isArchived && isConfirmedInvalid(item)) markMiscByTracking(update.trackingNumber);
        rehydrated++;
      }
    }

    for (const { alternate, primary } of alternates) {
      addAlternateTracking(primary, alternate);
    }
    for (const { linked, main } of links) {
      const child = getPackageByTracking(linked);
      const parent = getPackageByTracking(main);
      if (child && parent) linkSameParcel(parent.id!, child.id!, main);
    }
    // Restored order IDs (from remarks) let rows of the same order merge into one package
    mergeSameOrderPackages();

    if (rehydrated > 0) {
      console.log(`[17TRACK] Rehydrated ${rehydrated} packages from 17TRACK cloud account.`);
    }
    return { rehydrated };
  } catch (err) {
    console.warn('[17TRACK] Rehydration failed:', err instanceof Error ? err.message : String(err));
    return { rehydrated: 0 };
  }
}
