/**
 * Sends through a relay vendor's HTTP API with an API key, as an alternative
 * to an SMTP login. Only fetch is needed, no TCP socket.
 *
 * Mailgun receives the full MIME message Mailroom builds. The others take
 * JSON; Mailroom's Message-ID goes along as a custom header (replies also
 * thread by References and subject if a vendor replaces it).
 */
import type { OutgoingAttachment } from "./send.ts";
import type { ApiProvider, MailgunRegion } from "../../shared/sending.ts";
import { buildMimeMessage, envelopeAddress, formatMailbox } from "./mime.ts";

export interface RelayApiConfig {
  provider: ApiProvider;
  apiKey: string;
  /** Mailgun sending domain. */
  domain?: string;
  /** Mailgun region. */
  region?: MailgunRegion;
}

export interface ApiMessage {
  from: { address: string; name?: string };
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string;
  attachments?: OutgoingAttachment[];
  replyTo?: string;
  messageId: string;
  /** Headers such as In-Reply-To, References and Auto-Submitted. */
  headers: Record<string, string>;
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface ApiRequest {
  url: string;
  init: RequestInit;
}

export const PROVIDER_NAMES: Record<ApiProvider, string> = {
  smtp2go: "SMTP2GO",
  postmark: "Postmark",
  mailgun: "Mailgun",
  sendgrid: "SendGrid",
  resend: "Resend",
  brevo: "Brevo",
};

const encoder = new TextEncoder();

function base64(content: OutgoingAttachment["content"]): string {
  const bytes = typeof content === "string"
    ? encoder.encode(content)
    : content instanceof ArrayBuffer
      ? new Uint8Array(content)
      : new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const cid = (item: OutgoingAttachment) => item.contentId!.replace(/^<|>$/g, "");
const isInline = (item: OutgoingAttachment) => item.disposition === "inline" && Boolean(item.contentId);
const bare = (entries: string[] | undefined) => (entries ?? []).map(envelopeAddress);
const mimeType = (item: OutgoingAttachment) => item.type || "application/octet-stream";

function pick(headers: Record<string, string>, names: string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => names.includes(name) && value));
}

/** Field and header names of a JSON request, never values, to explain a rejected request. */
function describeRequest(request: ApiRequest): string {
  if (typeof request.init.body !== "string") return "";
  try {
    const body = JSON.parse(request.init.body) as Record<string, unknown>;
    const fields = Object.keys(body).filter((key) => key !== "api_key");
    const headers = Array.isArray(body.custom_headers)
      ? (body.custom_headers as { header?: string }[]).map((item) => item.header).filter(Boolean)
      : [];
    return ` (sent ${request.url.split("/").slice(-2).join("/")} with ${fields.join(", ")}${headers.length ? `; headers ${headers.join(", ")}` : ""})`;
  } catch {
    return "";
  }
}

function allHeaders(message: ApiMessage): Record<string, string> {
  return { "Message-ID": message.messageId, ...message.headers };
}

const json = (url: string, headers: Record<string, string>, body: unknown): ApiRequest => ({
  url,
  init: {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: JSON.stringify(body),
  },
});

/** Builds the vendor request. Exported for tests. */
export function buildApiRequest(config: RelayApiConfig, message: ApiMessage): ApiRequest {
  const attachments = message.attachments ?? [];
  const inline = attachments.filter(isInline);
  const attached = attachments.filter((item) => !isInline(item));
  const sender = formatMailbox(message.from.address, message.from.name);

  switch (config.provider) {
    case "smtp2go": {
      if (!message.bcc?.length) {
        // https://developers.smtp2go.com/reference/send-mime-email
        // The MIME endpoint takes the exact message Mailroom builds (Message-ID,
        // threading headers, inline images), with no JSON fields to get wrong.
        const mime = buildMimeMessage({
          from: message.from,
          to: message.to,
          cc: message.cc,
          subject: message.subject,
          text: message.text,
          html: message.html,
          attachments: message.attachments,
          replyTo: message.replyTo,
          messageId: message.messageId,
          headers: message.headers,
        });
        return json("https://api.smtp2go.com/v3/email/mime", { "X-Smtp2go-Api-Key": config.apiKey }, {
          mime_email: btoa(mime),
        });
      }
      // Bcc needs envelope recipients the MIME endpoint can't take, so use the JSON
      // endpoint with only standard threading headers.
      // https://developers.smtp2go.com/reference/send-standard-email
      const threading = Object.entries({
        ...(message.replyTo ? { "Reply-To": message.replyTo } : {}),
        ...pick(message.headers, ["In-Reply-To", "References", "Auto-Submitted"]),
      });
      return json("https://api.smtp2go.com/v3/email/send", { "X-Smtp2go-Api-Key": config.apiKey }, {
        sender,
        to: message.to,
        ...(message.cc?.length ? { cc: message.cc } : {}),
        bcc: message.bcc,
        subject: message.subject,
        ...(message.text ? { text_body: message.text } : {}),
        ...(message.html !== undefined ? { html_body: message.html } : {}),
        ...(threading.length ? { custom_headers: threading.map(([header, value]) => ({ header, value })) } : {}),
        ...(attached.length
          ? { attachments: attached.map((item) => ({ filename: item.filename, fileblob: base64(item.content), mimetype: mimeType(item) })) }
          : {}),
        // SMTP2GO uses an inline's filename as its Content-ID.
        ...(inline.length
          ? { inlines: inline.map((item) => ({ filename: cid(item), fileblob: base64(item.content), mimetype: mimeType(item) })) }
          : {}),
      });
    }

    case "postmark":
      // https://postmarkapp.com/developer/api/email-api
      return json("https://api.postmarkapp.com/email", { "X-Postmark-Server-Token": config.apiKey }, {
        From: sender,
        To: message.to.join(", "),
        ...(message.cc?.length ? { Cc: message.cc.join(", ") } : {}),
        ...(message.bcc?.length ? { Bcc: message.bcc.join(", ") } : {}),
        Subject: message.subject,
        TextBody: message.text,
        ...(message.html !== undefined ? { HtmlBody: message.html } : {}),
        ...(message.replyTo ? { ReplyTo: message.replyTo } : {}),
        Headers: Object.entries(allHeaders(message)).map(([Name, Value]) => ({ Name, Value })),
        ...(attachments.length
          ? {
            Attachments: attachments.map((item) => ({
              Name: item.filename,
              Content: base64(item.content),
              ContentType: mimeType(item),
              ...(isInline(item) ? { ContentID: `cid:${cid(item)}` } : {}),
            })),
          }
          : {}),
        MessageStream: "outbound",
      });

    case "sendgrid":
      // https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send
      return json("https://api.sendgrid.com/v3/mail/send", { Authorization: `Bearer ${config.apiKey}` }, {
        personalizations: [{
          to: bare(message.to).map((email) => ({ email })),
          ...(message.cc?.length ? { cc: bare(message.cc).map((email) => ({ email })) } : {}),
          ...(message.bcc?.length ? { bcc: bare(message.bcc).map((email) => ({ email })) } : {}),
        }],
        from: { email: message.from.address, ...(message.from.name ? { name: message.from.name } : {}) },
        ...(message.replyTo ? { reply_to: { email: envelopeAddress(message.replyTo) } } : {}),
        subject: message.subject,
        content: [
          { type: "text/plain", value: message.text || " " },
          ...(message.html !== undefined ? [{ type: "text/html", value: message.html }] : []),
        ],
        headers: allHeaders(message),
        ...(attachments.length
          ? {
            attachments: attachments.map((item) => ({
              content: base64(item.content),
              filename: item.filename,
              type: mimeType(item),
              disposition: isInline(item) ? "inline" : "attachment",
              ...(isInline(item) ? { content_id: cid(item) } : {}),
            })),
          }
          : {}),
      });

    case "resend":
      // https://resend.com/docs/api-reference/emails/send-email
      return json("https://api.resend.com/emails", { Authorization: `Bearer ${config.apiKey}` }, {
        from: sender,
        to: message.to,
        ...(message.cc?.length ? { cc: message.cc } : {}),
        ...(message.bcc?.length ? { bcc: message.bcc } : {}),
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        subject: message.subject,
        text: message.text,
        ...(message.html !== undefined ? { html: message.html } : {}),
        headers: allHeaders(message),
        ...(attachments.length
          ? {
            attachments: attachments.map((item) => ({
              filename: item.filename,
              content: base64(item.content),
              content_type: mimeType(item),
              ...(isInline(item) ? { content_id: cid(item) } : {}),
            })),
          }
          : {}),
      });

    case "brevo":
      // https://developers.brevo.com/reference/sendtransacemail
      // Brevo has no Content-ID for attachments, so inline images arrive as attachments.
      return json("https://api.brevo.com/v3/smtp/email", { "api-key": config.apiKey }, {
        sender: { email: message.from.address, ...(message.from.name ? { name: message.from.name } : {}) },
        to: bare(message.to).map((email) => ({ email })),
        ...(message.cc?.length ? { cc: bare(message.cc).map((email) => ({ email })) } : {}),
        ...(message.bcc?.length ? { bcc: bare(message.bcc).map((email) => ({ email })) } : {}),
        ...(message.replyTo ? { replyTo: { email: envelopeAddress(message.replyTo) } } : {}),
        subject: message.subject,
        textContent: message.text,
        ...(message.html !== undefined ? { htmlContent: message.html } : {}),
        headers: allHeaders(message),
        ...(attachments.length
          ? { attachment: attachments.map((item) => ({ name: item.filename, content: base64(item.content) })) }
          : {}),
      });

    case "mailgun": {
      // https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages/post-v3--domain-name--messages-mime
      const host = config.region === "eu" ? "api.eu.mailgun.net" : "api.mailgun.net";
      const mime = buildMimeMessage({
        from: message.from,
        to: message.to,
        cc: message.cc,
        subject: message.subject,
        text: message.text,
        html: message.html,
        attachments: message.attachments,
        replyTo: message.replyTo,
        messageId: message.messageId,
        headers: message.headers,
      });
      const form = new FormData();
      // "to" lists every envelope recipient, Bcc included; the MIME has no Bcc header.
      form.append("to", [...bare(message.to), ...bare(message.cc), ...bare(message.bcc)].join(","));
      form.append("message", new Blob([mime], { type: "message/rfc822" }), "message.mime");
      return {
        url: `https://${host}/v3/${encodeURIComponent(config.domain ?? "")}/messages.mime`,
        init: {
          method: "POST",
          headers: { Authorization: `Basic ${btoa(`api:${config.apiKey}`)}`, Accept: "application/json" },
          body: form,
        },
      };
    }
  }
}

/** Reads a vendor's error text out of its JSON reply. */
function errorDetail(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const value = body as Record<string, unknown>;
  const data = value.data as Record<string, unknown> | undefined;
  if (typeof data?.error === "string") return data.error;
  if (Array.isArray(value.errors)) {
    const messages = value.errors
      .map((item) => (item && typeof item === "object" ? (item as { message?: unknown }).message : item))
      .filter((item): item is string => typeof item === "string");
    if (messages.length) return messages.join("; ");
  }
  if (typeof value.message === "string") return value.message;
  if (typeof value.Message === "string") return value.Message;
  return null;
}

export async function sendViaApi(config: RelayApiConfig, message: ApiMessage, fetcher: Fetch = fetch): Promise<void> {
  const name = PROVIDER_NAMES[config.provider];
  const request = buildApiRequest(config, message);
  let response: Response;
  try {
    response = await fetcher(request.url, request.init);
  } catch (error) {
    throw new Error(`Couldn't reach ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const detail = errorDetail(body) ?? (text && !body ? text.slice(0, 200) : null);

  if (response.status === 401 || response.status === 403) {
    throw new Error(`${name} rejected the API key${detail ? `: ${detail}` : ""}. Check it in Settings > Sending.`);
  }
  if (!response.ok) {
    console.error("Relay API rejected a send", { provider: config.provider, status: response.status, request: describeRequest(request) });
    throw new Error(`${name} didn't send the email: ${detail ?? `HTTP ${response.status}`}${describeRequest(request)}`);
  }
  // Some vendors answer 200 while reporting a problem in the body.
  const data = (body as { data?: { failed?: number; failures?: unknown[]; error?: string } } | null)?.data;
  if (config.provider === "smtp2go" && (data?.error || (data?.failed ?? 0) > 0)) {
    const failures = (data?.failures ?? []).map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
    throw new Error(`${name} didn't send the email${data?.error ? `: ${data.error}` : failures.length ? `: ${failures.join("; ").slice(0, 300)}` : ""}${describeRequest(request)}`);
  }
  const code = (body as { ErrorCode?: number } | null)?.ErrorCode;
  if (config.provider === "postmark" && typeof code === "number" && code !== 0) {
    throw new Error(`${name} didn't send the email: ${detail ?? `error ${code}`}`);
  }
}
