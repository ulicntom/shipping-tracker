import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CarrierWebhookUpdate, PackageStatus, TrackingCheckpoint } from './types.ts';
import {
  getActiveTrackedPackages,
  getTrackedPackagesForExport,
  format17TrackRemark,
  markPackageRegistered,
  updatePackageFromCarrier,
  setPackageMisc,
  getDb,
} from './db.ts';

const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0Y5iQN3VNofXPtZXYZe9
75ojD+Gb+yPBrlrKj2t4XvYHE+pYmFzGPTvDmB3t1OfHujdgBVc3VJBSFsHezm4kz
4iqIChHLKeFvuux+i/Uq+zo1QdC72qteUMHF925qPLe3xU/QJj6BFR9mA4VrUwXt8
eWI58ozizBH31PclxiPNT+yYYXRUV3QJvbZ+FJGL3gYUu1k44WILQzDZfBJMRf+My
LHZew6+XtYB8E2+PXc/R7TtLPcMDsPvARrAJMhu5b+yfwJM1zOFChAz3U1w0Zkj1y
VJQaa/aktmfd0KyFkU2M0xNpPIIcQkywUGCMZEmJkEIyyV/I+H/NvQ+qqU5llwIDAQAB
-----END PUBLIC KEY-----`;

let cachedCookies: string[] | null = null;
let lastLoginTimeMs = 0;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export function reset17TrackBuyerSession(): void {
  cachedCookies = null;
  lastLoginTimeMs = 0;
}

export function rsaEncryptPassword(password: string): string {
  return crypto.publicEncrypt(
    {
      key: PUBLIC_KEY_PEM,
      padding: crypto.constants.RSA_PKCS1_PADDING,
    },
    Buffer.from(password, 'utf-8')
  ).toString('base64');
}

export function map17TrackStatus(tag: unknown): PackageStatus {
  if (typeof tag === 'number') {
    switch (tag) {
      case 40:
        return 'delivered';
      case 30:
      case 35:
        return 'out_for_delivery';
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

export function extract17TrackUpdate(entry: any): CarrierWebhookUpdate | null {
  const trackInfo = entry?.track_info;
  if (!trackInfo) return null;

  const latestStatusTag = trackInfo?.latest_status?.status;
  const latestEvent = trackInfo?.latest_event;
  const providerObj = trackInfo?.tracking?.providers?.[0];
  const providerName = providerObj?.provider?.name;
  const rawEvents: any[] = Array.isArray(providerObj?.events) ? providerObj.events : [];

  const checkpoints: TrackingCheckpoint[] = rawEvents
    .slice(0, 6)
    .map((ev: any) => ({
      timeIso: String(ev?.time_iso ?? ev?.time_utc ?? ''),
      description: String(ev?.description ?? '').trim(),
      location: ev?.location ? String(ev.location).trim() : undefined,
    }))
    .filter((c) => c.description.length > 0);

  const fallbackEvent = checkpoints[0];
  const lastEventText = latestEvent?.description
    ? String(latestEvent.description).trim()
    : fallbackEvent?.description;
  const latestLocation = latestEvent?.location
    ? String(latestEvent.location).trim()
    : fallbackEvent?.location;
  const lastEventTimeIso = latestEvent?.time_iso
    ? String(latestEvent.time_iso)
    : fallbackEvent?.timeIso;

  return {
    trackingNumber: String(entry.number),
    carrier: providerName ? String(providerName) : undefined,
    status: map17TrackStatus(latestStatusTag ?? entry?.track?.e),
    latestLocation: latestLocation || undefined,
    lastEventText: lastEventText || undefined,
    lastEventTimeIso: lastEventTimeIso || undefined,
    eventsJson: checkpoints.length > 0 ? JSON.stringify(checkpoints) : undefined,
    estimatedDeliveryIso: trackInfo?.time_metrics?.estimated_delivery_date?.from ?? undefined,
    updatedAtIso: lastEventTimeIso || new Date().toISOString(),
  };
}

export async function login17TrackBuyer(email: string, pass: string): Promise<string[]> {
  const encPassword = rsaEncryptPassword(pass);
  const res = await fetch('https://user.17track.net/user-api/v1/sign-in-by-password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    },
    body: JSON.stringify({ account: email.trim(), password: encPassword, source: 0 }),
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

export async function call17TrackBuyerOrderApi(
  method: string,
  param: Record<string, unknown>,
  cookies: string[]
): Promise<{ Code: number; Message?: string; Json?: any }> {
  const cookieHeader = cookies.map((c) => c.split(';')[0]).join('; ');
  const csrfToken = cookies.find((c) => c.includes('csrf_token='))?.match(/csrf_token=([^;]+)/)?.[1];
  const res = await fetch('https://buyer.17track.net/orderapi/call', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      Cookie: cookieHeader,
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    },
    body: JSON.stringify({
      version: '1.0',
      method,
      param,
      sourcetype: 0,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw new Error(`17TRACK OrderApi ${method} failed with HTTP ${res.status}`);
  }

  return res.json() as Promise<{ Code: number; Message?: string; Json?: any }>;
}

export interface Import17TrackResult {
  total: number;
  registered: number;
  remarksUpdated: number;
  archived: number;
  skipped: number;
  errors: string[];
}

export async function set17TrackRemark(
  trackInfoId: string,
  remark: string,
  cookies: string[]
): Promise<boolean> {
  if (!trackInfoId || !remark) return false;
  try {
    const res = await call17TrackBuyerOrderApi(
      'SetTrackRemark',
      { TrackInfoId: trackInfoId, Remark: remark.slice(0, 200) },
      cookies
    );
    return res.Code === 0;
  } catch (err) {
    console.warn(`[17TRACK] Failed to set remark on ${trackInfoId}:`, err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function importDbPackagesTo17Track(options: {
  includeDelivered?: boolean;
} = { includeDelivered: true }): Promise<Import17TrackResult> {
  const email = process.env.SEVENTEENTRACK_EMAIL;
  const pass = process.env.SEVENTEENTRACK_PASSWORD;

  if (!email || !pass) {
    throw new Error('SEVENTEENTRACK_EMAIL and SEVENTEENTRACK_PASSWORD are required to import into 17TRACK.');
  }

  const packagesToImport = getTrackedPackagesForExport(options.includeDelivered ?? true);
  const result: Import17TrackResult = {
    total: packagesToImport.length,
    registered: 0,
    remarksUpdated: 0,
    archived: 0,
    skipped: 0,
    errors: [],
  };

  if (packagesToImport.length === 0) {
    return result;
  }

  if (!cachedCookies || Date.now() - lastLoginTimeMs > SESSION_TTL_MS) {
    await login17TrackBuyer(email, pass);
  }
  const cookies = cachedCookies!;

  // 1. Fetch current active packages in 17TRACK account
  const activeRes = await call17TrackBuyerOrderApi(
    'GetTrackInfoList',
    { IsArchived: false, Page: 1, PerPage: 50 },
    cookies
  );
  const activeItems: any[] = typeof activeRes.Json === 'string' ? JSON.parse(activeRes.Json) : activeRes.Json ?? [];

  let archivedItems: any[] = [];
  try {
    const archRes = await call17TrackBuyerOrderApi(
      'GetTrackInfoList',
      { IsArchived: true, Page: 1, PerPage: 50 },
      cookies
    );
    archivedItems = typeof archRes.Json === 'string' ? JSON.parse(archRes.Json) : archRes.Json ?? [];
  } catch {
    // Non-critical if archived list cannot be fetched
  }

  const existingMap = new Map<string, { trackInfoId: string; remark?: string; isArchived: boolean }>();
  for (const item of activeItems) {
    const code = String(item.FTrackNo || item.trackNo || item.number || '').trim();
    if (code) {
      existingMap.set(code, {
        trackInfoId: String(item.FTrackInfoId || ''),
        remark: item.FRemark,
        isArchived: false,
      });
    }
  }
  for (const item of archivedItems) {
    const code = String(item.FTrackNo || item.trackNo || item.number || '').trim();
    if (code && !existingMap.has(code)) {
      existingMap.set(code, {
        trackInfoId: String(item.FTrackInfoId || ''),
        remark: item.FRemark,
        isArchived: true,
      });
    }
  }

  // 2. Iterate each package from SQLite
  for (const pkg of packagesToImport) {
    const num = pkg.trackingNumber.trim();
    if (!num) {
      result.skipped++;
      continue;
    }

    let trackInfoId = existingMap.get(num)?.trackInfoId;
    let isArchived = existingMap.get(num)?.isArchived ?? false;
    let existingRemark = existingMap.get(num)?.remark;

    // Register if missing in 17TRACK
    if (!trackInfoId) {
      try {
        const addRes = await call17TrackBuyerOrderApi('AddTrackNo', { TrackNos: [num] }, cookies);
        if (addRes.Code === 0 || addRes.Code === -11010101) {
          result.registered++;
          markPackageRegistered(num);
          console.log(`[17TRACK IMPORT] Registered ${num} (${pkg.merchant || 'Unknown'})`);

          const addedItem = addRes.Json?.Items?.[0];
          if (addedItem?.FTrackInfoId) {
            trackInfoId = String(addedItem.FTrackInfoId);
          }
        } else {
          result.errors.push(`Failed to register ${num}: ${addRes.Message || 'code ' + addRes.Code}`);
        }
      } catch (err) {
        result.errors.push(`Add ${num} error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      markPackageRegistered(num);
    }

    // If trackInfoId is still missing (e.g. duplicate or newly added without Items), re-query active list
    if (!trackInfoId) {
      try {
        const queryRes = await call17TrackBuyerOrderApi(
          'GetTrackInfoList',
          { IsArchived: false, Page: 1, PerPage: 50 },
          cookies
        );
        const latestItems: any[] = typeof queryRes.Json === 'string' ? JSON.parse(queryRes.Json) : queryRes.Json ?? [];
        const match = latestItems.find((it) => String(it.FTrackNo || it.trackNo || '').trim() === num);
        if (match) {
          trackInfoId = String(match.FTrackInfoId || '');
          existingRemark = match.FRemark;
        }
      } catch {
        // ignore
      }
    }

    // Set or update remark
    const targetRemark = format17TrackRemark(pkg);
    if (trackInfoId && targetRemark && existingRemark !== targetRemark) {
      try {
        const remarkOk = await set17TrackRemark(trackInfoId, targetRemark, cookies);
        if (remarkOk) {
          result.remarksUpdated++;
          console.log(`[17TRACK IMPORT] Set remark on ${num}: "${targetRemark}"`);
        }
      } catch (err) {
        result.errors.push(`Remark ${num} error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Auto-archive delivered packages if active
    if (trackInfoId && pkg.status === 'delivered' && !isArchived) {
      try {
        await call17TrackBuyerOrderApi('SetTrackArchived', { TrackInfoIds: [trackInfoId] }, cookies);
        result.archived++;
        console.log(`[17TRACK IMPORT] Archived delivered package ${num}`);
      } catch (err) {
        result.errors.push(`Archive ${num} error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return result;
}

export async function sync17TrackBuyer(
  trackingNumbers: string[],
  email: string,
  pass: string
): Promise<CarrierWebhookUpdate[]> {
  if (trackingNumbers.length === 0) return [];

  if (!cachedCookies || Date.now() - lastLoginTimeMs > SESSION_TTL_MS) {
    await login17TrackBuyer(email, pass);
  }
  const cookies = cachedCookies!;

  // 1. Fetch current active packages in 17TRACK account
  const listRes = await call17TrackBuyerOrderApi(
    'GetTrackInfoList',
    { IsArchived: false, Page: 1, PerPage: 50 },
    cookies
  );

  const items: any[] = typeof listRes.Json === 'string' ? JSON.parse(listRes.Json) : listRes.Json ?? [];
  const existingMap = new Map<string, any>();
  for (const item of items) {
    const code = String(item.FTrackNo || item.trackNo || item.number || '').trim();
    if (code) existingMap.set(code, item);
  }

  // 2. Register any untracked packages
  for (const num of trackingNumbers) {
    if (!existingMap.has(num)) {
      try {
        const addRes = await call17TrackBuyerOrderApi('AddTrackNo', { TrackNos: [num] }, cookies);
        if (addRes.Code === 0 || addRes.Code === -11010101) {
          markPackageRegistered(num);
          console.log(`[17TRACK] Added package ${num} to tracking list`);
        } else {
          console.warn(`[17TRACK] 17TRACK could not track ${num} (code ${addRes.Code}): moving to Misc`);
          const pkgRow = getDb().prepare('SELECT id FROM packages WHERE tracking_number = ?').get(num) as { id: number } | undefined;
          if (pkgRow) {
            setPackageMisc(pkgRow.id, true);
          }
        }
      } catch (err) {
        console.warn(`[17TRACK] Could not add ${num}:`, err instanceof Error ? err.message : String(err));
      }
    } else {
      markPackageRegistered(num);
    }
  }

  // 3. Convert entries to CarrierWebhookUpdate
  const updates: CarrierWebhookUpdate[] = [];
  for (const [code, item] of existingMap.entries()) {
    let lastEventText: string | undefined;
    let latestLocation: string | undefined;
    let lastEventTimeIso: string | undefined;
    const checkpoints: TrackingCheckpoint[] = [];

    if (item.FLastEvent) {
      try {
        const ev = typeof item.FLastEvent === 'string' ? JSON.parse(item.FLastEvent) : item.FLastEvent;
        lastEventText = ev.z ? String(ev.z).trim() : undefined;
        latestLocation = [ev.c, ev.d].filter(Boolean).join(', ') || undefined;
        if (ev.a) {
          lastEventTimeIso = new Date(ev.a).toISOString();
        }
        if (lastEventText) {
          checkpoints.push({
            timeIso: lastEventTimeIso || new Date().toISOString(),
            description: lastEventText,
            location: latestLocation,
          });
        }
      } catch {
        // Ignore json parse error
      }
    }

    if (Array.isArray(item.FCheckpoints)) {
      for (const cp of item.FCheckpoints.slice(0, 6)) {
        const desc = String(cp.z || cp.description || '').trim();
        if (desc) {
          checkpoints.push({
            timeIso: cp.a ? new Date(cp.a).toISOString() : String(cp.timeIso || ''),
            description: desc,
            location: [cp.c, cp.d].filter(Boolean).join(', ') || undefined,
          });
        }
      }
    }

    const status = map17TrackStatus(item.FPackageState ?? item.state);
    const update: CarrierWebhookUpdate = {
      trackingNumber: code,
      carrier: item.FFirstCarrierName || item.carrier || undefined,
      status,
      lastEventText,
      latestLocation,
      lastEventTimeIso,
      eventsJson: checkpoints.length > 0 ? JSON.stringify(checkpoints) : undefined,
      updatedAtIso: lastEventTimeIso || new Date().toISOString(),
    };
    updates.push(update);

    // 4. Auto-archive delivered packages to keep slots under 40
    if (status === 'delivered' && item.FTrackInfoId) {
      try {
        await call17TrackBuyerOrderApi('SetTrackArchived', { TrackInfoIds: [String(item.FTrackInfoId)] }, cookies);
      } catch {
        // Non-critical
      }
    }
  }

  return updates;
}

/**
 * Fallback Developer API method (when SEVENTEENTRACK_KEY is provided)
 */
export async function fetch17TrackStatus(
  trackingNumbers: string[],
  apiKey: string
): Promise<CarrierWebhookUpdate[]> {
  if (!apiKey || trackingNumbers.length === 0) return [];
  const results: CarrierWebhookUpdate[] = [];
  const cleanNumbers = trackingNumbers.map((n) => n.trim()).filter(Boolean);

  try {
    const regRes = await fetch('https://api.17track.net/track/v2.2/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', '17token': apiKey },
      body: JSON.stringify(cleanNumbers.map((num) => ({ number: num }))),
      signal: AbortSignal.timeout(10_000),
    });

    if (regRes.ok) {
      await sleep(5000);
    }

    const trackRes = await fetch('https://api.17track.net/track/v2.2/gettrackinfo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', '17token': apiKey },
      body: JSON.stringify(cleanNumbers.map((num) => ({ number: num }))),
      signal: AbortSignal.timeout(10_000),
    });

    if (!trackRes.ok) return [];
    const data = (await trackRes.json()) as { data?: { accepted?: any[] } };
    const accepted = data.data?.accepted || [];
    for (const item of accepted) {
      const parsedUpdate = extract17TrackUpdate(item);
      if (parsedUpdate) results.push(parsedUpdate);
    }
  } catch (err) {
    console.warn('[17TRACK] API query failed:', err instanceof Error ? err.message : String(err));
  }
  return results;
}

/**
 * Checks all active packages against 17TRACK and updates SQLite.
 */
export async function syncCarrierStatuses(): Promise<{ checked: number; updated: number }> {
  const activePackages = getActiveTrackedPackages();
  const codes = activePackages
    .map((p) => p.tracking_number.trim())
    .filter(Boolean);

  if (codes.length === 0) {
    return { checked: 0, updated: 0 };
  }

  const email = process.env.SEVENTEENTRACK_EMAIL;
  const pass = process.env.SEVENTEENTRACK_PASSWORD;
  const apiKey = process.env.SEVENTEENTRACK_KEY || process.env.TRACK17_KEY;

  let updates: CarrierWebhookUpdate[] = [];

  if (email && pass) {
    try {
      updates = await sync17TrackBuyer(codes, email, pass);
    } catch (err) {
      console.warn('[17TRACK] Consumer account sync failed:', err instanceof Error ? err.message : String(err));
    }
  } else if (apiKey) {
    updates = await fetch17TrackStatus(codes, apiKey);
  } else {
    console.info('[CARRIER] No 17TRACK credentials configured (set SEVENTEENTRACK_EMAIL and SEVENTEENTRACK_PASSWORD in .env).');
    return { checked: codes.length, updated: 0 };
  }

  let updatedCount = 0;
  for (const u of updates) {
    if (updatePackageFromCarrier(u)) {
      updatedCount++;
    }
  }

  return { checked: codes.length, updated: updatedCount };
}

/**
 * Rehydrates packages from the user's 17TRACK account on cold start.
 * Parses "[Merchant] Item Summary" remarks and populates the local/in-memory SQLite database.
 */
export async function rehydrateFrom17Track(): Promise<{ rehydrated: number }> {
  const email = process.env.SEVENTEENTRACK_EMAIL;
  const pass = process.env.SEVENTEENTRACK_PASSWORD;

  if (!email || !pass) {
    return { rehydrated: 0 };
  }

  try {
    if (!cachedCookies || Date.now() - lastLoginTimeMs > SESSION_TTL_MS) {
      await login17TrackBuyer(email, pass);
    }
    const cookies = cachedCookies!;

    const activeRes = await call17TrackBuyerOrderApi(
      'GetTrackInfoList',
      { IsArchived: false, Page: 1, PerPage: 50 },
      cookies
    );
    const activeItems: any[] = typeof activeRes.Json === 'string' ? JSON.parse(activeRes.Json) : activeRes.Json ?? [];
    activeItems.forEach((it) => {
      it._isArchived = false;
    });

    let archivedItems: any[] = [];
    try {
      const archRes = await call17TrackBuyerOrderApi(
        'GetTrackInfoList',
        { IsArchived: true, Page: 1, PerPage: 50 },
        cookies
      );
      archivedItems = typeof archRes.Json === 'string' ? JSON.parse(archRes.Json) : archRes.Json ?? [];
      archivedItems.forEach((it) => {
        it._isArchived = true;
      });
    } catch {
      // Ignore archived fetch error
    }

    const allItems = [...activeItems, ...archivedItems];
    const db = getDb();
    let rehydratedCount = 0;

    for (const item of allItems) {
      const trackNo = String(item.FTrackNo || item.trackNo || item.number || '').trim();
      if (!trackNo) continue;

      const existing = db
        .prepare('SELECT id FROM packages WHERE tracking_number = ? LIMIT 1')
        .get(trackNo) as { id: number } | undefined;

      let lastEventText: string | undefined;
      let latestLocation: string | undefined;
      let lastEventTimeIso: string | undefined;
      const checkpoints: TrackingCheckpoint[] = [];

      if (item.FLastEvent) {
        try {
          const ev = typeof item.FLastEvent === 'string' ? JSON.parse(item.FLastEvent) : item.FLastEvent;
          lastEventText = ev.z ? String(ev.z).trim() : undefined;
          latestLocation = [ev.c, ev.d].filter(Boolean).join(', ') || undefined;
          if (ev.a) {
            lastEventTimeIso = new Date(ev.a).toISOString();
          }
          if (lastEventText) {
            checkpoints.push({
              timeIso: lastEventTimeIso || new Date().toISOString(),
              description: lastEventText,
              location: latestLocation,
            });
          }
        } catch {}
      }

      const isArchived = Boolean(item._isArchived);
      const status = isArchived ? 'delivered' : map17TrackStatus(item.FPackageState ?? item.state);
      const carrier = item.FFirstCarrierName || item.carrier || null;

      // Parse remark: "[Merchant] Item Summary"
      const remarkStr = String(item.FRemark || '').trim();
      const match = remarkStr.match(/^\[([^\]]+)\]\s*(.*)$/);
      const merchant = match ? match[1].trim() : (remarkStr ? 'Online Order' : null);
      const itemSummary = match ? match[2].trim() : (remarkStr || null);

      if (!existing) {
        db.prepare(`
          INSERT INTO packages (
            tracking_number, carrier, merchant, item_summary, status,
            status_rank, latest_location, last_event_text, last_event_time_iso,
            events_json, tracker_registered, is_misc, updated_at_iso
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
        `).run(
          trackNo,
          carrier,
          merchant,
          itemSummary,
          status,
          status === 'delivered' ? 4 : status === 'out_for_delivery' ? 3 : 2,
          latestLocation || null,
          lastEventText || null,
          lastEventTimeIso || null,
          checkpoints.length > 0 ? JSON.stringify(checkpoints) : null,
          lastEventTimeIso || new Date().toISOString()
        );
        rehydratedCount++;
      } else {
        updatePackageFromCarrier({
          trackingNumber: trackNo,
          carrier: carrier || undefined,
          status,
          lastEventText,
          latestLocation,
          lastEventTimeIso,
          eventsJson: checkpoints.length > 0 ? JSON.stringify(checkpoints) : undefined,
          updatedAtIso: lastEventTimeIso || new Date().toISOString(),
        });
      }
    }

    if (rehydratedCount > 0) {
      console.log(`[17TRACK] Rehydrated ${rehydratedCount} packages from 17TRACK cloud account.`);
    }
    return { rehydrated: rehydratedCount };
  } catch (err) {
    console.warn('[17TRACK] Rehydration failed:', err instanceof Error ? err.message : String(err));
    return { rehydrated: 0 };
  }
}
