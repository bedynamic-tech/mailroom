import { Hono } from "hono";
import {
  DEFAULT_SMTP_PORT,
  isApiProvider,
  isRelayAuth,
  isSendMethod,
  isSmtpSecurity,
  validateApiKey,
  validateDomain,
  validateSmtpFields,
  type SendingSettings,
  type SendingSettingsInput,
} from "../../shared/sending.ts";
import { isEmailAddress } from "../../shared/recipients.ts";
import { checkSmtpRelay, encryptLegacySecrets, sendViaRelayApi, sendViaSmtp, type OutgoingEmail } from "../email/send.ts";
import { decryptSecret, encryptSecret, MissingEncryptionKeyError, type SecretsEnv } from "../secrets.ts";
import { PROVIDER_NAMES, type Fetch, type RelayApiConfig } from "../email/relay-api.ts";
import type { SmtpConfig, SmtpConnect } from "../email/smtp.ts";

type SendingEnv = {
  Bindings: {
    DB: D1Database;
    EMAIL?: unknown;
    SMTP_CONNECT?: SmtpConnect;
    RELAY_FETCH?: Fetch;
    SETTINGS_ENCRYPTION_KEY?: string;
  };
};

/**
 * Settings > Sending: Cloudflare Email Sending or an SMTP relay, signed in
 * with an SMTP login or a vendor API key. Passwords and keys are write-only;
 * reads only say whether one is saved.
 */
export const sendingApi = new Hono<SendingEnv>();

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Passwords and API keys are only accepted over HTTPS (local development aside),
// so they are never carried in plain text between the browser and Mailroom.
sendingApi.use("*", async (c, next) => {
  if (c.req.method !== "GET") {
    const url = new URL(c.req.url);
    if (url.protocol !== "https:" && !LOCAL_HOSTS.has(url.hostname)) {
      return c.json({ error: "Sending settings can only be changed over HTTPS." }, 400);
    }
  }
  await next();
});

interface StoredSending {
  send_method: string | null;
  relay_auth: string | null;
  smtp_host: string | null;
  smtp_port: number | null;
  smtp_security: string | null;
  smtp_username: string | null;
  smtp_password: string | null;
  relay_provider: string | null;
  relay_api_key: string | null;
  relay_api_domain: string | null;
  relay_api_region: string | null;
}

async function stored(db: D1Database): Promise<StoredSending | null> {
  return db.prepare(
    `SELECT send_method, relay_auth, smtp_host, smtp_port, smtp_security, smtp_username, smtp_password,
            relay_provider, relay_api_key, relay_api_domain, relay_api_region
     FROM global_settings WHERE id = 1`,
  ).first<StoredSending>();
}

sendingApi.get("/", async (c) => {
  const row = await stored(c.env.DB);
  if (row) await encryptLegacySecrets(c.env, c.env.DB, row);
  const apiKey = row?.relay_api_key
    ? await decryptSecret(c.env, "relay_api_key", row.relay_api_key).catch(() => null)
    : null;
  const security = isSmtpSecurity(row?.smtp_security) ? row.smtp_security : "starttls";
  const result: SendingSettings = {
    method: isSendMethod(row?.send_method) ? row.send_method : "cloudflare",
    auth: isRelayAuth(row?.relay_auth) ? row.relay_auth : "login",
    smtp: {
      host: row?.smtp_host ?? "",
      port: row?.smtp_port ?? DEFAULT_SMTP_PORT[security],
      security,
      username: row?.smtp_username ?? "",
      password_set: Boolean(row?.smtp_password),
    },
    api: {
      provider: isApiProvider(row?.relay_provider) ? row.relay_provider : "smtp2go",
      api_key_set: Boolean(row?.relay_api_key),
      key_hint: apiKey && apiKey.length >= 12 ? apiKey.slice(-4) : null,
      domain: row?.relay_api_domain ?? "",
      region: row?.relay_api_region === "eu" ? "eu" : "us",
    },
    cloudflare_available: Boolean(c.env.EMAIL),
  };
  return c.json(result);
});

/** Resolves typed SMTP fields, falling back to the saved password when none was typed. */
async function resolveSmtp(
  env: SecretsEnv & { DB: D1Database },
  body: Partial<SendingSettingsInput> | null,
): Promise<SmtpConfig | { error: string }> {
  const fields = validateSmtpFields(body ?? {});
  if ("error" in fields) return fields;
  const saved = fields.password === null ? (await stored(env.DB))?.smtp_password ?? null : null;
  const password = fields.password ?? (saved ? await decryptSecret(env, "smtp_password", saved) : null);
  if (!password) return { error: "Enter the SMTP password" };
  return { host: fields.host, port: fields.port, security: fields.security, username: fields.username, password };
}

/** Resolves typed API fields; the saved key is reused only for the same provider. */
async function resolveApi(
  env: SecretsEnv & { DB: D1Database },
  body: Partial<SendingSettingsInput> | null,
): Promise<RelayApiConfig | { error: string }> {
  if (!isApiProvider(body?.provider)) return { error: "Choose your relay provider" };
  const provider = body.provider;
  const typed = validateApiKey(body.api_key);
  if (typed !== null && typeof typed !== "string") return typed;
  let apiKey = typed;
  if (apiKey === null) {
    const saved = await stored(env.DB);
    if (saved?.relay_provider === provider && saved.relay_api_key) {
      apiKey = await decryptSecret(env, "relay_api_key", saved.relay_api_key);
    }
  }
  if (!apiKey) return { error: `Enter your ${PROVIDER_NAMES[provider]} API key` };
  if (provider !== "mailgun") return { provider, apiKey };
  const domain = validateDomain(body.domain);
  if (typeof domain !== "string") return domain;
  return { provider, apiKey, domain, region: body.region === "eu" ? "eu" : "us" };
}

type Resolved = { kind: "smtp"; config: SmtpConfig } | { kind: "api"; config: RelayApiConfig } | { error: string };

async function resolveRelay(
  env: SecretsEnv & { DB: D1Database },
  body: Partial<SendingSettingsInput> | null,
): Promise<Resolved> {
  if (body?.auth === "api_key") {
    const config = await resolveApi(env, body);
    return "error" in config ? config : { kind: "api", config };
  }
  const config = await resolveSmtp(env, body);
  return "error" in config ? config : { kind: "smtp", config };
}

const CLEAR_SMTP =
  "smtp_host = NULL, smtp_port = NULL, smtp_security = NULL, smtp_username = NULL, smtp_password = NULL";
const CLEAR_API =
  "relay_provider = NULL, relay_api_key = NULL, relay_api_domain = NULL, relay_api_region = NULL";
// Columns from migration 0040 that are no longer read.
const CLEAR_LEGACY = "smtp_transport = 'smtp', smtp2go_api_key = NULL";

sendingApi.put("/", async (c) => {
  const body = await c.req.json<Partial<SendingSettingsInput>>().catch(() => null);
  if (!isSendMethod(body?.method)) return c.json({ error: "Choose Cloudflare Email Sending or SMTP relay" }, 400);

  if (body.method === "cloudflare") {
    // Saving a new option clears the previous relay configuration and its secrets.
    await c.env.DB.prepare(
      `UPDATE global_settings
       SET send_method = 'cloudflare', relay_auth = 'login', ${CLEAR_SMTP}, ${CLEAR_API}, ${CLEAR_LEGACY},
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = 1`,
    ).run();
    return c.json({ ok: true });
  }

  const relay = await resolveRelay(c.env, body).catch((error: unknown) => ({
    error: error instanceof Error ? error.message : "Couldn't read the saved settings",
  }));
  if ("error" in relay) return c.json({ error: relay.error }, 400);
  if (!c.env.SETTINGS_ENCRYPTION_KEY) return c.json({ error: new MissingEncryptionKeyError().message }, 503);
  if (relay.kind === "api") {
    await c.env.DB.prepare(
      `UPDATE global_settings
       SET send_method = 'smtp', relay_auth = 'api_key', relay_provider = ?, relay_api_key = ?,
           relay_api_domain = ?, relay_api_region = ?, ${CLEAR_SMTP}, ${CLEAR_LEGACY},
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = 1`,
    )
      .bind(
        relay.config.provider,
        await encryptSecret(c.env, "relay_api_key", relay.config.apiKey),
        relay.config.domain ?? null,
        relay.config.region ?? null,
      )
      .run();
    return c.json({ ok: true });
  }
  const config = relay.config;
  await c.env.DB.prepare(
    `UPDATE global_settings
     SET send_method = 'smtp', relay_auth = 'login', smtp_host = ?, smtp_port = ?, smtp_security = ?,
         smtp_username = ?, smtp_password = ?, ${CLEAR_API}, ${CLEAR_LEGACY},
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = 1`,
  )
    .bind(
      config.host,
      config.port,
      config.security,
      config.username,
      await encryptSecret(c.env, "smtp_password", config.password),
    )
    .run();
  return c.json({ ok: true });
});

/**
 * Tries the relay fields as typed (saved or not). With a recipient and an
 * Inbox it sends a short test email; without, an SMTP login only signs in.
 */
sendingApi.post("/test", async (c) => {
  const body = await c.req
    .json<Partial<SendingSettingsInput> & { to?: unknown; from_mailbox_id?: unknown }>()
    .catch(() => null);
  const relay = await resolveRelay(c.env, body).catch((error: unknown) => ({
    error: error instanceof Error ? error.message : "Couldn't read the saved settings",
  }));
  if ("error" in relay) return c.json({ error: relay.error }, 400);

  const to = typeof body?.to === "string" ? body.to.trim() : "";
  const where = relay.kind === "api"
    ? `the ${PROVIDER_NAMES[relay.config.provider]} API`
    : `${relay.config.host}:${relay.config.port}`;
  try {
    if (!to) {
      if (relay.kind === "api") return c.json({ error: "Enter an address to send the test to" }, 400);
      await checkSmtpRelay(c.env, relay.config);
      return c.json({ ok: true, sent: false });
    }
    if (!isEmailAddress(to)) return c.json({ error: "Enter a valid address to send the test to" }, 400);
    const mailboxId = Number(body?.from_mailbox_id);
    const mailbox = Number.isSafeInteger(mailboxId)
      ? await c.env.DB.prepare("SELECT address, display_name FROM mailboxes WHERE id = ?")
        .bind(mailboxId)
        .first<{ address: string; display_name: string | null }>()
      : null;
    if (!mailbox) return c.json({ error: "Choose an inbox to send the test from" }, 400);
    const mail: OutgoingEmail = {
      from: { address: mailbox.address, name: mailbox.display_name ?? undefined },
      to: [to],
      subject: "Mailroom relay test",
      text: `This is a test email from Mailroom, sent through ${where}.\n\nIf you can read this, sending works.`,
    };
    const headers = { "Auto-Submitted": "auto-generated" };
    if (relay.kind === "api") await sendViaRelayApi(c.env, relay.config, mail, headers);
    else await sendViaSmtp(c.env, relay.config, mail, headers);
    return c.json({ ok: true, sent: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error("Relay test failed", { where, error: message });
    return c.json({ error: message }, 502);
  }
});
