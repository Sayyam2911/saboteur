import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

// The GitHub token is stored encrypted in `users.access_token`. The web app encrypts it at sign-in;
// only the worker decrypts it, outside the run containers (docs/08-github.md). AES-256-GCM, key
// derived from the app key. Imported as `@saboteur/shared/crypto` so browser code never pulls it in.

const PREFIX = "v1";

function keyFrom(appKey: string): Buffer {
  if (!appKey) throw new Error("the encryption key is empty");
  return scryptSync(appKey, "saboteur-token-key", 32);
}

export function encryptToken(plain: string, appKey: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(appKey), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [PREFIX, iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}

export function decryptToken(stored: string, appKey: string): string {
  const [prefix, iv, tag, data] = stored.split(":");
  if (prefix !== PREFIX || !iv || !tag || !data) throw new Error("the stored token is not in a known format");
  const decipher = createDecipheriv("aes-256-gcm", keyFrom(appKey), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  try {
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("could not decrypt the stored token (wrong key or damaged data)");
  }
}
