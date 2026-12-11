/**
 * Outbound mail. Sends through Cloudflare Email Sending (send_email binding)
 * by default, or through an SMTP relay when Settings chooses one. Callers
 * only see this interface, so the provider is decided here alone.
 */
import { buildMimeMessage, createMessageId, envelopeAddress } from "./mime.ts";
import { smtpSend, type SmtpConfig, type SmtpConnect } from "./smtp.ts";
import { sendViaApi, type RelayApiConfig } from "./relay-api.ts";
import { isApiProvider } from "../../shared/sending.ts";
import { decryptSecret, encryptSecret, isEncrypted, type SecretsEnv } from "../secrets.ts";
import { isSmtpSecurity } from "../../shared/sending.ts";

/** Matches the `attachments` entries accepted by the send_email binding. */
export interface OutgoingAttachment {
  /** Raw text or binary content (never base64 on the Workers binding). */
  content: string | ArrayBuffer | ArrayBufferView;
  filename: string;
  type: string;
  disposition: "attachment" | "inline";
  contentId?: string;
}

export interface OutgoingEmail {
  from: { address: string; name?: string };
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  /** Optional HTML alternative, sent alongside `text`. */
  html?: string;
  attachments?: OutgoingAttachment[];
  /** RFC Message-ID of the message being replied to */
  inReplyTo?: string;
  /** Full References chain, oldest first */
  references?: string[];
  /** Set for agent-sent mail so recipients' auto-responders stay quiet (RFC 3834) */
  autoSubmitted?: "auto-replied" | "auto-generated";
  /** Durable send-attempt id for tracing an ambiguous send in provider logs. */
  attemptId?: string;
  /** Where recipients' replies go instead of the From address. */
  replyTo?: string;
  /** The Mail Rule that forwarded this email; inbound copies carrying it are never forwarded again. */
  forwardedByRule?: number;
}

/** Marks email a Mail Rule forwarded, so a copy arriving back is not forwarded again. */
export const FORWARD_HEADER = "X-Mailroom-Forward";

export interface SendEmailEnv {
  /** Test hook: replaces Workers TCP sockets for the SMTP path. */
  SMTP_CONNECT?: SmtpConnect;
  /** Test hook: replaces fetch for the relay API path. */
  RELAY_FETCH?: (input: string, init: RequestInit) => Promise<Response>;
  EMAIL: {
    send(message: {
      from: string | { email: string; name?: string };
      to: string | Array<string | { email: string; name?: string }>;
      cc?: string | Array<string | { email: string; name?: string }>;
      bcc?: string | Array<string | { email: string; name?: string }>;
      subject: string;
      text?: string;
      html?: string;
      attachments?: OutgoingAttachment[];
      headers?: Record<string, string>;
      replyTo?: string;
    }): Promise<{ messageId: string }>;
  };
}

export interface SendResult {
  /**
   * Message-ID assigned by Cloudflare (it cannot be set manually), stored so
   * future inbound replies can be matched back to this thread via References.
   */
  messageId: string;
}

/** Read for the sending method; without a DB mail goes through Cloudflare. */
type SendEnv = SendEmailEnv & SecretsEnv & { DB?: D1Database };

export async function sendEmail(env: SendEnv, mail: OutgoingEmail): Promise<SendResult> {
  const headers: Record<string, string> = {};
  if (mail.inReplyTo) headers["In-Reply-To"] = mail.inReplyTo;
  if (mail.references?.length) headers["References"] = mail.references.join(" ");
  if (mail.autoSubmitted) headers["Auto-Submitted"] = mail.autoSubmitted;
  if (mail.attemptId) headers["X-Mailroom-Attempt"] = mail.attemptId;
  if (mail.forwardedByRule !== undefined) headers[FORWARD_HEADER] = String(mail.forwardedByRule);

  const relay = await loadRelay(env);
  if (relay?.kind === "smtp") return sendViaSmtp(env, relay.config, mail, headers);
  if (relay?.kind === "api") return sendViaRelayApi(env, relay.config, mail, headers);

  if (!env.EMAIL) throw new Error("Email sending isn't configured for this deployment");
  const result = await env.EMAIL.send({
    from: mail.from.name
      ? { email: mail.from.address, name: mail.from.name }
      : mail.from.address,
    to: mail.to,
    ...(mail.cc?.length ? { cc: mail.cc } : {}),
    ...(mail.bcc?.length ? { bcc: mail.bcc } : {}),
    subject: mail.subject,
    text: mail.text,
    ...(mail.html ? { html: mail.html } : {}),
    ...(mail.attachments?.length ? { attachments: mail.attachments } : {}),
    ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
    headers,
  });

  const messageId = result.messageId.startsWith("<")
    ? result.messageId
    : `<${result.messageId}>`;
  return { messageId };
}

export type Relay = { kind: "smtp"; config: SmtpConfig } | { kind: "api"; config: RelayApiConfig };

/** The saved relay when Settings chooses one, otherwise null (Cloudflare). */
export async function loadRelay(env: SecretsEnv & { DB?: D1Database }): Promise<Relay | null> {
  if (!env.DB) return null;
  const row = await env.DB.prepare(
    `SELECT send_method, relay_auth, smtp_host, smtp_port, smtp_security, smtp_username, smtp_password,
            relay_provider, relay_api_key, relay_api_domain, relay_api_region
     FROM global_settings WHERE id = 1`,
  ).first<{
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
  }>();
  if (row?.send_method !== "smtp") return null;
  await encryptLegacySecrets(env, env.DB, row);
  if (row.relay_auth === "api_key") {
    if (!isApiProvider(row.relay_provider) || !row.relay_api_key) {
      throw new Error("The relay API key is missing. Add it in Settings > Sending.");
    }
    if (row.relay_provider === "mailgun" && !row.relay_api_domain) {
      throw new Error("The Mailgun sending domain is missing. Add it in Settings > Sending.");
    }
    return {
      kind: "api",
      config: {
        provider: row.relay_provider,
        apiKey: await decryptSecret(env, "relay_api_key", row.relay_api_key),
        domain: row.relay_api_domain ?? undefined,
        region: row.relay_api_region === "eu" ? "eu" : "us",
      },
    };
  }
  if (!row.smtp_host || !row.smtp_port || !isSmtpSecurity(row.smtp_security)) {
    throw new Error("The SMTP relay isn't fully set up. Finish it in Settings > Sending.");
  }
  return {
    kind: "smtp",
    config: {
      host: row.smtp_host,
      port: Number(row.smtp_port),
      security: row.smtp_security,
      username: row.smtp_username ?? "",
      password: row.smtp_password ? await decryptSecret(env, "smtp_password", row.smtp_password) : "",
    },
  };
}

/** The saved SMTP login relay, or null when Settings choose anything else. */
/**
 * Encrypts a password or API key saved before Settings encrypted them, so it
 * stops sitting in the database as plain text. Needs the encryption key;
 * without one the value is left alone and still works.
 */
export async function encryptLegacySecrets(
  env: SecretsEnv,
  db: D1Database,
  row: { smtp_password: string | null; relay_api_key: string | null },
): Promise<void> {
  if (!env.SETTINGS_ENCRYPTION_KEY) return;
  for (const column of ["smtp_password", "relay_api_key"] as const) {
    const value = row[column];
    if (!value || isEncrypted(value)) continue;
    const sealed = await encryptSecret(env, column, value);
    // Only replace the exact plain value read, in case it changed meanwhile.
    await db.prepare(`UPDATE global_settings SET ${column} = ? WHERE id = 1 AND ${column} = ?`)
      .bind(sealed, value)
      .run();
    row[column] = sealed;
  }
}

export async function loadSmtpRelay(env: SecretsEnv & { DB?: D1Database }): Promise<SmtpConfig | null> {
  const relay = await loadRelay(env);
  return relay?.kind === "smtp" ? relay.config : null;
}

function checkedAddresses(mail: OutgoingEmail): { from: string; recipients: string[] } {
  const recipients = [...mail.to, ...(mail.cc ?? []), ...(mail.bcc ?? [])].map(envelopeAddress);
  const from = envelopeAddress(mail.from.address);
  for (const address of [from, ...recipients]) {
    if (!/^[^\s<>@]+@[^\s<>@]+$/.test(address)) throw new Error(`Invalid email address: ${address}`);
  }
  return { from, recipients };
}

/** Sends through a relay vendor's HTTP API with an API key. */
export async function sendViaRelayApi(
  env: Pick<SendEmailEnv, "RELAY_FETCH">,
  config: RelayApiConfig,
  mail: OutgoingEmail,
  headers: Record<string, string> = {},
): Promise<SendResult> {
  const { from } = checkedAddresses(mail);
  const messageId = createMessageId(from);
  await sendViaApi(
    config,
    {
      from: mail.from,
      to: mail.to,
      cc: mail.cc,
      bcc: mail.bcc,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      attachments: mail.attachments,
      replyTo: mail.replyTo,
      messageId,
      headers,
    },
    env.RELAY_FETCH,
  );
  return { messageId };
}

async function smtpConnect(env: Pick<SendEmailEnv, "SMTP_CONNECT">): Promise<SmtpConnect> {
  if (env.SMTP_CONNECT) return env.SMTP_CONNECT;
  // Loaded lazily: cloudflare:sockets only exists inside the Workers runtime.
  const { connectSmtp } = await import("./smtp-socket.ts");
  return connectSmtp;
}

/**
 * Sends through an SMTP relay. Mailroom writes the Message-ID itself, so
 * replies thread back exactly as with Cloudflare. The envelope sender is the
 * From address, so bounce notices come back to the Inbox that sent the mail.
 */
export async function sendViaSmtp(
  env: Pick<SendEmailEnv, "SMTP_CONNECT">,
  config: SmtpConfig,
  mail: OutgoingEmail,
  headers: Record<string, string> = {},
): Promise<SendResult> {
  const { from, recipients } = checkedAddresses(mail);
  const messageId = createMessageId(from);
  const data = buildMimeMessage({
    from: mail.from,
    to: mail.to,
    cc: mail.cc,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    attachments: mail.attachments,
    replyTo: mail.replyTo,
    messageId,
    headers,
  });
  await smtpSend(await smtpConnect(env), config, {
    from,
    recipients: [...new Set(recipients.map((address) => address.toLowerCase()))],
    data,
  });
  return { messageId };
}

/** Signs in to a relay without sending anything, to check the settings. */
export async function checkSmtpRelay(env: Pick<SendEmailEnv, "SMTP_CONNECT">, config: SmtpConfig): Promise<void> {
  await smtpSend(await smtpConnect(env), config);
}
