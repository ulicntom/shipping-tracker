/**
 * Shared identifier validation and merchant/courier knowledge.
 * Single source of truth used by extraction, Gmail link parsing, and reconciliation.
 */

/** Words that extractors (especially LLMs) emit in place of a real tracking number. */
export const INVALID_TRACKING_WORDS = new Set([
  'n/a', 'na', 'none', 'null', 'undefined', 'unknown', 'no', 'tbd', 'pending', '-', '--',
  'false', 'true', 'number', 'details', 'order', 'tracking', 'package', 'shipment',
  'item', 'items', 'delivery', 'standard', 'express', 'courier',
]);

/** Words that extractors emit in place of a real order ID. */
export const INVALID_ORDER_WORDS = new Set([
  'number', 'details', 'summary', 'confirmation', 'status', 'update', 'shipped', 'delivered',
  'package', 'shipment', 'information', 'n/a', 'na', 'none', 'null', 'undefined', 'unknown',
  '-', '--', 'false', 'true',
]);

export function isValidTrackingNumber(track?: string | null): boolean {
  if (!track || typeof track !== 'string') return false;
  const clean = track.trim();
  if (clean.length < 5 || clean.length > 40) return false;
  if (INVALID_TRACKING_WORDS.has(clean.toLowerCase())) return false;
  if (!/[0-9]/.test(clean)) return false;
  if (clean.split(/\s+/).length > 2) return false;
  return true;
}

export function isValidOrderId(orderId?: string | null): boolean {
  if (!orderId || typeof orderId !== 'string') return false;
  const clean = orderId.trim();
  if (clean.length < 5 || clean.length > 50) return false;
  if (INVALID_ORDER_WORDS.has(clean.toLowerCase())) return false;
  if (!/[0-9a-zA-Z]/.test(clean)) return false;
  if (clean.split(/\s+/).length > 2) return false;
  return true;
}

/** Maps merchant name variants to a canonical retail family. */
const KNOWN_RETAILERS: Record<string, string> = {
  aliexpress: 'aliexpress',
  alza: 'alza',
  'alza.cz': 'alza',
  uniqlo: 'uniqlo',
  mchose: 'mchose',
  amazon: 'amazon',
  ebay: 'ebay',
  apple: 'apple',
  czc: 'czc',
  'czc.cz': 'czc',
  bestbuy: 'bestbuy',
  'best buy': 'bestbuy',
  walmart: 'walmart',
  target: 'target',
  ikea: 'ikea',
  zalando: 'zalando',
  'gts alive': 'gts alive',
  isic: 'gts alive',
  temu: 'temu',
  shein: 'shein',
  allegro: 'allegro',
};
const RETAIL_FAMILIES = new Set(Object.values(KNOWN_RETAILERS));

/** Courier names that sometimes end up in the merchant field. */
const COURIER_NAMES = [
  'česká pošta', 'ceska posta', 'czech post', 'balíkovna', 'balikovna', 'dhl', 'gls', 'ppl', 'dpd',
  'ups', 'usps', 'fedex', 'yunexpress', 'cainiao', 'postnl', 'packeta', 'zasilkovna', 'zásilkovna',
  'carrier', 'postal',
];

export function isCourierName(name?: string | null): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  return COURIER_NAMES.some((c) => lower.includes(c));
}

function normalizeMerchantFamily(m?: string | null): string | null {
  if (!m) return null;
  const s = m.trim().toLowerCase().replace(/[._-]/g, ' ');
  for (const [key, family] of Object.entries(KNOWN_RETAILERS)) {
    if (s === key || s.includes(key)) return family;
  }
  return s;
}

/**
 * True when two merchant names could refer to the same store.
 * Unknown/missing merchants are compatible with anything; two different known retailers,
 * or a known retailer vs. a courier name, never are.
 */
export function isMerchantCompatible(m1?: string | null, m2?: string | null): boolean {
  if (!m1 || !m2) return true;
  const f1 = normalizeMerchantFamily(m1);
  const f2 = normalizeMerchantFamily(m2);
  if (!f1 || !f2) return true;
  if (f1 === f2) return true;

  if (RETAIL_FAMILIES.has(f1) && RETAIL_FAMILIES.has(f2)) return false;
  if ((RETAIL_FAMILIES.has(f1) && isCourierName(f2)) || (RETAIL_FAMILIES.has(f2) && isCourierName(f1))) {
    return false;
  }

  return f1.length >= 4 && f2.length >= 4 && (f1.includes(f2) || f2.includes(f1));
}

/**
 * True when two order IDs refer to the same order: equal ignoring case, or (for long IDs of 15+ chars)
 * one is a prefix of the other, e.g. Uniqlo's `0720009032610192351` vs `0720009032610192351-3649415`.
 */
export function sameOrderId(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x === y) return true;
  return Math.min(x.length, y.length) >= 15 && (x.startsWith(y) || y.startsWith(x));
}

/**
 * Picks a package's main tracking number from all codes seen for it, given oldest first:
 * the newest one. After a carrier handover the newest code is the one that keeps reporting
 * (e.g. Česká pošta `DR…` after a Cainiao `AP…` export code). Recency comes from email order
 * (oldest first) and, when merging rows, from the latest 17TRACK event; no carrier-specific rules.
 */
export function choosePrimaryTracking(codesOldestFirst: string[]): string | null {
  const codes = codesOldestFirst.map((c) => c.trim()).filter(Boolean);
  return codes.at(-1) ?? null;
}
