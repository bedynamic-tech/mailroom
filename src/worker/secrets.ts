/**
 * Encrypts passwords and API keys saved in Settings (AES-256-GCM). The key is
 * the SETTINGS_ENCRYPTION_KEY Worker secret, which scripts/deploy.mjs creates
 * once, so the database alone never holds a readable credential.
 *
 * Stored values look like "enc:v1:<iv>:<ciphertext>" (base64). Each value is
 * bound to its column name, so a ciphertext copied into another column
 * won't decrypt.
 */

export interface SecretsEnv {
  SETTINGS_ENCRYPTION_KEY?: string;
}

const PREFIX = "enc:v1:";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class MissingEncryptionKeyError extends Error {
  constructor() {
    super(
      "This server has no SETTINGS_ENCRYPTION_KEY secret, so passwords and API keys can't be stored safely. " +
        "Deploy again to create it, or add a random 32-byte base64 value as that Worker secret.",
    );
    this.name = "MissingEncryptionKeyError";
  }
}

export function isEncrypted(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(PREFIX);
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function importKey(env: SecretsEnv): Promise<CryptoKey> {
  const raw = env.SETTINGS_ENCRYPTION_KEY?.trim();
  if (!raw) throw new MissingEncryptionKeyError();
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(raw);
  } catch {
    throw new Error("SETTINGS_ENCRYPTION_KEY must be base64.");
  }
  if (bytes.length !== 32) throw new Error("SETTINGS_ENCRYPTION_KEY must be 32 bytes, base64 encoded.");
  return crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(env: SecretsEnv, column: string, plaintext: string): Promise<string> {
  const key = await importKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(column) },
    key,
    encoder.encode(plaintext),
  );
  return `${PREFIX}${toBase64(iv)}:${toBase64(new Uint8Array(sealed))}`;
}

/** Decrypts a stored value. Values saved before encryption existed are returned as they are. */
export async function decryptSecret(env: SecretsEnv, column: string, stored: string): Promise<string> {
  if (!isEncrypted(stored)) return stored;
  const [iv, sealed] = stored.slice(PREFIX.length).split(":");
  if (!iv || !sealed) throw new Error(`The saved ${column} is damaged. Enter it again in Settings > Sending.`);
  const key = await importKey(env);
  try {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(iv), additionalData: encoder.encode(column) },
      key,
      fromBase64(sealed),
    );
    return decoder.decode(opened);
  } catch {
    throw new Error(
      `The saved ${column} can't be decrypted, likely because SETTINGS_ENCRYPTION_KEY changed. Enter it again in Settings > Sending.`,
    );
  }
}
