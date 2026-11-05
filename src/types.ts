export type PackageStatus = 'ordered' | 'shipped' | 'out_for_delivery' | 'delivered' | 'exception';

/**
 * Progress rank per status (higher = further along). An exception is a problem while in transit,
 * so it ranks with `shipped` and never outranks `delivered`. Derived, never stored.
 */
export const STATUS_RANKS: Record<PackageStatus, number> = {
  ordered: 1,
  shipped: 2,
  exception: 2,
  out_for_delivery: 3,
  delivered: 4,
};

export function isPackageStatus(value: unknown): value is PackageStatus {
  return typeof value === 'string' && Object.hasOwn(STATUS_RANKS, value);
}

export interface GmailHeader {
  name: string;
  value: string;
}

export interface GmailMessagePart {
  partId?: string;
  mimeType: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: {
    size: number;
    data?: string;
  };
  parts?: GmailMessagePart[];
}

export interface GmailMessageResponse {
  id: string;
  threadId: string;
  internalDate: string;
  payload: GmailMessagePart;
}

export interface GmailListResponse {
  messages?: Array<{ id: string; threadId: string }>;
  nextPageToken?: string;
}

export interface ParsedEmail {
  gmailMessageId: string;
  threadId: string;
  subject: string;
  sender: string;
  receivedAtIso: string;
  cleanBody: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
}

export interface TrackingCheckpoint {
  timeIso: string;
  description: string;
  location?: string;
}

export interface PackageRecord {
  id?: number;
  threadId: string;
  lastGmailMessageId: string;
  orderId?: string | null;
  trackingNumber?: string | null;
  altTrackingNumbers?: string[] | null;
  carrier?: string | null;
  merchant?: string | null;
  itemSummary?: string | null;
  status: PackageStatus;
  statusRank: number;
  latestLocation?: string | null;
  orderedAtIso?: string | null;
  updatedAtIso: string;
  estimatedDeliveryIso?: string | null;
  trackerRegistered?: boolean;
  isMisc?: boolean;
  lastEventText?: string | null;
  lastEventTimeIso?: string | null;
  eventsJson?: string | null;
  /** When the carrier was last queried (17TRACK's `FCompleteUpdate`), not when we last synced. */
  carrierCheckedAtIso?: string | null;
  /** Hidden from the dashboard by the user; still synced, still in the database. */
  isHidden?: boolean;
  /** The user put this in Manual by hand, so carrier sync must not promote it back to Active. */
  miscPinned?: boolean;
}

export interface CarrierWebhookUpdate {
  trackingNumber: string;
  carrier?: string;
  status: PackageStatus;
  latestLocation?: string;
  lastEventText?: string;
  lastEventTimeIso?: string;
  eventsJson?: string;
  estimatedDeliveryIso?: string;
  updatedAtIso?: string;
  /** 17TRACK's own "Tracked" time: when it last finished asking the carrier. */
  carrierCheckedAtIso?: string;
}

export interface ExtractedShipment {
  isShipping: boolean;
  orderId?: string | null;
  trackingNumber?: string | null;
  /** Other codes of the same parcel seen in the email (e.g. only in a tracking link). */
  altTrackingNumbers?: string[];
  carrier?: string | null;
  merchant?: string | null;
  itemSummary?: string | null;
  status: PackageStatus;
  latestLocation?: string | null;
  lastEventText?: string | null;
}

export interface BatchExtractionResult {
  gmailMessageId: string;
  isShipping: boolean;
  shipments: ExtractedShipment[];
}
