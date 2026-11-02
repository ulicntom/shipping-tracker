import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

let customKey: Buffer | null = null;

function getEncryptionKey(): Buffer {
  if (customKey) {
    return customKey;
  }
  const envKey = process.env.TOKEN_ENCRYPTION_KEY;
  if (envKey) {
    if (envKey.length === 64) {
      return Buffer.from(envKey, 'hex');
    }
    return scryptSync(envKey, 'shipping-tracker-salt', 32);
  }
  // Deterministic local fallback if no key is provided in environment
  return scryptSync('shipping-tracker-dev-key', 'shipping-tracker-salt', 32);
}

export function setEncryptionKey(key?: string | Buffer | null): void {
  if (!key) {
    customKey = null;
    return;
  }
  if (Buffer.isBuffer(key)) {
    customKey = key;
  } else if (key.length === 64) {
    customKey = Buffer.from(key, 'hex');
  } else {
    customKey = scryptSync(key, 'shipping-tracker-salt', 32);
  }
}

/**
 * Encrypts an object into a compact string format: <iv_hex>:<auth_tag_hex>:<ciphertext_hex>
 */
export function encryptPayload(data: object): string {
  const key = getEncryptionKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const jsonStr = JSON.stringify(data);
  const encrypted = Buffer.concat([cipher.update(jsonStr, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts a compact string format: <iv_hex>:<auth_tag_hex>:<ciphertext_hex> back into an object.
 */
export function decryptPayload<T>(payloadStr: string): T {
  const parts = payloadStr.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted payload format. Expected <iv>:<auth_tag>:<ciphertext>.');
  }

  const [ivHex, authTagHex, encryptedHex] = parts;
  const key = getEncryptionKey();
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedHex, 'hex')),
    decipher.final(),
  ]);

  return JSON.parse(decrypted.toString('utf8')) as T;
}
