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
