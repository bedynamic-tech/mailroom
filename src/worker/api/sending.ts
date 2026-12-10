import { Hono } from "hono";
import {
  DEFAULT_SMTP_PORT,
  isSendMethod,
  isSmtpSecurity,
  validateSmtpFields,
  type SendingSettings,
  type SendingSettingsInput,
} from "../../shared/sending.ts";
import { isEmailAddress } from "../../shared/recipients.ts";
import { checkSmtpRelay, sendViaSmtp } from "../email/send.ts";
import type { SmtpConfig, SmtpConnect } from "../email/smtp.ts";

type SendingEnv = { Bindings: { DB: D1Database; EMAIL?: unknown; SMTP_CONNECT?: SmtpConnect } };

/**
 * Settings > General > Sending: Cloudflare Email Sending or an SMTP relay.
 * The relay password is write-only; reads only say whether one is saved.
 */
export const sendingApi = new Hono<SendingEnv>();

interface StoredSending {
  send_method: string | null;
  smtp_host: string | null;
  smtp_port: number | null;
  smtp_security: string | null;
  smtp_username: string | null;
  smtp_password: string | null;
}

async function stored(db: D1Database): Promise<StoredSending | null> {
  return db.prepare(
    `SELECT send_method, smtp_host, smtp_port, smtp_security, smtp_username, smtp_password
     FROM global_settings WHERE id = 1`,
  ).first<StoredSending>();
}

sendingApi.get("/", async (c) => {
  const row = await stored(c.env.DB);
  const security = isSmtpSecurity(row?.smtp_security) ? row.smtp_security : "starttls";
  const result: SendingSettings = {
    method: isSendMethod(row?.send_method) ? row.send_method : "cloudflare",
    smtp: {
      host: row?.smtp_host ?? "",
      port: row?.smtp_port ?? DEFAULT_SMTP_PORT[security],
      security,
      username: row?.smtp_username ?? "",
      password_set: Boolean(row?.smtp_password),
    },
    cloudflare_available: Boolean(c.env.EMAIL),
  };
  return c.json(result);
});

/** Resolves typed SMTP fields, falling back to the saved password when none was typed. */
async function resolveConfig(
  db: D1Database,
  body: Partial<SendingSettingsInput> | null,
): Promise<SmtpConfig | { error: string }> {
  const fields = validateSmtpFields(body ?? {});
  if ("error" in fields) return fields;
  const password = fields.password ?? (await stored(db))?.smtp_password ?? null;
  if (!password) return { error: "Enter the SMTP password" };
  return { host: fields.host, port: fields.port, security: fields.security, username: fields.username, password };
}

sendingApi.put("/", async (c) => {
  const body = await c.req.json<Partial<SendingSettingsInput>>().catch(() => null);
  if (!isSendMethod(body?.method)) return c.json({ error: "Choose Cloudflare Email Sending or SMTP relay" }, 400);

  if (body.method === "cloudflare") {
    // Keep the relay details so switching back to SMTP needs no retyping.
    await c.env.DB.prepare(
      `UPDATE global_settings
       SET send_method = 'cloudflare', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = 1`,
    ).run();
    return c.json({ ok: true });
  }

  const config = await resolveConfig(c.env.DB, body);
  if ("error" in config) return c.json({ error: config.error }, 400);
  await c.env.DB.prepare(
    `UPDATE global_settings
     SET send_method = 'smtp', smtp_host = ?, smtp_port = ?, smtp_security = ?,
         smtp_username = ?, smtp_password = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = 1`,
  )
    .bind(config.host, config.port, config.security, config.username, config.password)
    .run();
  return c.json({ ok: true });
});

/**
 * Tries the SMTP fields as typed (saved or not). With a recipient and an
 * Inbox it sends a short test email; without, it only signs in.
 */
sendingApi.post("/test", async (c) => {
  const body = await c.req
    .json<Partial<SendingSettingsInput> & { to?: unknown; from_mailbox_id?: unknown }>()
    .catch(() => null);
  const config = await resolveConfig(c.env.DB, body);
  if ("error" in config) return c.json({ error: config.error }, 400);

  const to = typeof body?.to === "string" ? body.to.trim() : "";
  try {
    if (!to) {
      await checkSmtpRelay(c.env, config);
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
    await sendViaSmtp(c.env, config, {
      from: { address: mailbox.address, name: mailbox.display_name ?? undefined },
      to: [to],
      subject: "Mailroom SMTP relay test",
      text: `This is a test email from Mailroom, sent through ${config.host}:${config.port}.\n\nIf you can read this, the SMTP relay works.`,
      autoSubmitted: "auto-generated",
    }, { "Auto-Submitted": "auto-generated" });
    return c.json({ ok: true, sent: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error("SMTP relay test failed", { host: config.host, port: config.port, error: message });
    return c.json({ error: message }, 502);
  }
});
