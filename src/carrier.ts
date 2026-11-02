import type { CarrierWebhookUpdate, PackageStatus } from './types.ts';
import { getActiveTrackedPackages, updatePackageFromCarrier } from './db.ts';

export interface TrackingResult {
  trackingNumber: string;
  status: PackageStatus;
  lastEventText?: string;
  latestLocation?: string;
  carrier?: string;
  updatedAtIso?: string;
}

/**
 * Direct zero-config tracker for Česká pošta (Czech Post) and European international postal handovers.
 * Handles:
 * - Domestic Czech codes: DR..., RR..., BA..., NP..., VL...
 * - International UPU S10 codes ending in DE, CZ, NL, FR, GB, PL, CN, etc.
 */
export async function fetchCeskaPostaTracking(trackingNumber: string): Promise<TrackingResult | null> {
  const code = trackingNumber.trim();
  if (!code) return null;

  try {
    const url = `https://www.postaonline.cz/trackandtrace/-/zasilka/cislo?parcelNumbers=${encodeURIComponent(code)}`;
    const response = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) return null;

    const html = await response.text();
    const trMatches = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)];

    const events: string[] = [];
    for (const m of trMatches) {
      const text = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      // Skip header rows
      if (text && !text.includes('Číslo zásilky') && !text.includes('PSČ') && !text.includes('Místo vzniku')) {
        events.push(text);
      }
    }

    if (events.length === 0) return null;

    const latestEvent = events[0];
    const eventLower = latestEvent.toLowerCase();

    let status: PackageStatus = 'shipped';
    if (
      eventLower.includes('dodání zásilky') ||
      eventLower.includes('doručeno') ||
      eventLower.includes('vyzvednuto') ||
      eventLower.includes('byl doručen')
    ) {
      status = 'delivered';
    } else if (
      eventLower.includes('doručování zásilky') ||
      eventLower.includes('příprava zásilky k doručení') ||
      eventLower.includes('uložení zásilky') ||
      eventLower.includes('k vyzvednutí')
    ) {
      status = 'out_for_delivery';
    } else if (eventLower.includes('v přepravě') || eventLower.includes('údaje') || eventLower.includes('převzato')) {
      status = 'shipped';
    }

    // Try extracting location from event (e.g. "19007 Depo Praha 703" or "Praha 21")
    let location: string | undefined;
    const locMatch = latestEvent.match(/([0-9]{5}\s+[A-Za-z0-9\s-]+)$/);
    if (locMatch) {
      location = locMatch[1].trim();
    }

    return {
      trackingNumber: code,
      status,
      lastEventText: latestEvent,
      latestLocation: location,
      carrier: 'Česká pošta',
      updatedAtIso: new Date().toISOString(),
    };
  } catch (err) {
    console.warn(`[CARRIER] Failed to check Czech Post tracking for ${code}:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * 17TRACK v2.2 global multi-carrier tracking API integration.
 * Supported when SEVENTEENTRACK_KEY (or TRACK17_KEY) is configured.
 */
export async function fetch17TrackStatus(
  trackingNumbers: string[],
  apiKey: string
): Promise<TrackingResult[]> {
  if (!apiKey || trackingNumbers.length === 0) return [];

  const results: TrackingResult[] = [];
  const cleanNumbers = trackingNumbers.map((n) => n.trim()).filter(Boolean);

  try {
    // 1. Register packages with 17TRACK (idempotent; ignores already registered)
    await fetch('https://api.17track.net/track/v2.2/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        '17token': apiKey,
      },
      body: JSON.stringify(cleanNumbers.map((num) => ({ number: num }))),
      signal: AbortSignal.timeout(10_000),
    });

    // 2. Fetch live status
    const trackRes = await fetch('https://api.17track.net/track/v2.2/gettrackinfo', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        '17token': apiKey,
      },
      body: JSON.stringify(cleanNumbers.map((num) => ({ number: num }))),
      signal: AbortSignal.timeout(10_000),
    });

    if (!trackRes.ok) return [];

    const data = (await trackRes.json()) as {
      code: number;
      data?: {
        accepted?: Array<{
          number: string;
          track?: {
            e?: number; // Delivery status enum
            w1?: string; // Carrier code/name
            z0?: {
              a?: string; // Latest event time
              c?: string; // Latest location
              z?: string; // Latest status description
            };
          };
        }>;
      };
    };

    const accepted = data.data?.accepted || [];
    for (const item of accepted) {
      const track = item.track;
      if (!track) continue;

      let status: PackageStatus = 'shipped';
      // 17TRACK status codes: 0 = NotFound, 10 = InTransit, 20 = Expired, 30 = ReadyForPickUp, 35 = OutForDelivery, 40 = Delivered, 50 = Exception
      switch (track.e) {
        case 40:
          status = 'delivered';
          break;
        case 30:
        case 35:
          status = 'out_for_delivery';
          break;
        case 50:
          status = 'exception';
          break;
        case 10:
        default:
          status = 'shipped';
          break;
      }

      results.push({
        trackingNumber: item.number,
        status,
        lastEventText: track.z0?.z,
        latestLocation: track.z0?.c,
        carrier: track.w1,
        updatedAtIso: track.z0?.a ? new Date(track.z0.a).toISOString() : new Date().toISOString(),
      });
    }
  } catch (err) {
    console.warn('[CARRIER] Failed to query 17TRACK API:', err instanceof Error ? err.message : String(err));
  }

  return results;
}

/**
 * Checks all active packages against carrier tracking endpoints and updates their status in SQLite.
 */
export async function syncCarrierStatuses(): Promise<{ checked: number; updated: number }> {
  const activePackages = getActiveTrackedPackages();
  let updatedCount = 0;
  let checkedCount = 0;

  const seventeenTrackKey = process.env.SEVENTEENTRACK_KEY || process.env.TRACK17_KEY;
  const numbersFor17Track: string[] = [];

  for (const pkg of activePackages) {
    const code = pkg.tracking_number.trim();
    if (!code) continue;

    checkedCount++;

    // 1. Direct Česká pošta check for domestic and postal handover codes
    const isCzechOrPostal =
      /^(DR|RR|BA|NP|VL)[0-9]{9,10}[A-Z]?$/i.test(code) ||
      /^[A-Z]{2}[0-9]{9}(DE|CZ|NL|FR|GB|PL|AT|SK)$/i.test(code) ||
      pkg.carrier?.toLowerCase().includes('posta') ||
      pkg.carrier?.toLowerCase().includes('czech');

    if (isCzechOrPostal) {
      const result = await fetchCeskaPostaTracking(code);
      if (result) {
        const updatePayload: CarrierWebhookUpdate = {
          trackingNumber: code,
          carrier: pkg.carrier || result.carrier,
          status: result.status,
          latestLocation: result.latestLocation,
          lastEventText: result.lastEventText,
          updatedAtIso: result.updatedAtIso,
        };
        const didUpdate = updatePackageFromCarrier(updatePayload);
        if (didUpdate) updatedCount++;
        continue;
      }
    }

    // Queue for 17TRACK if API key configured
    if (seventeenTrackKey) {
      numbersFor17Track.push(code);
    }
  }

  // Batch query 17TRACK
  if (seventeenTrackKey && numbersFor17Track.length > 0) {
    const results = await fetch17TrackStatus(numbersFor17Track, seventeenTrackKey);
    for (const r of results) {
      const didUpdate = updatePackageFromCarrier({
        trackingNumber: r.trackingNumber,
        carrier: r.carrier,
        status: r.status,
        latestLocation: r.latestLocation,
        lastEventText: r.lastEventText,
        updatedAtIso: r.updatedAtIso,
      });
      if (didUpdate) updatedCount++;
    }
  }

  return { checked: checkedCount, updated: updatedCount };
}
