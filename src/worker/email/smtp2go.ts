/**
 * Sends through the SMTP2GO HTTP API with an API key, as an alternative to
 * an SMTP login. It needs no TCP socket, only fetch.
 * https://developers.smtp2go.com/docs/send-an-email
 */
import type { OutgoingAttachment } from "./send.ts";
import { formatMailbox } from "./mime.ts";

export const SMTP2GO_SEND_URL = "https://api.smtp2go.com/v3/email/send";

export interface Smtp2goMessage {
  from: { address: string; name?: string };
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string;
  attachments?: OutgoingAttachment[];
  /** Headers such as Message-ID, In-Reply-To, References and Reply-To. */
  headers: Record<string, string>;
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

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

/** The JSON body for /v3/email/send. The key goes in a header, not here. */
export function smtp2goPayload(message: Smtp2goMessage): Record<string, unknown> {
  const inline = (message.attachments ?? []).filter((item) => item.disposition === "inline" && item.contentId);
  const attached = (message.attachments ?? []).filter((item) => !inline.includes(item));
  return {
    sender: formatMailbox(message.from.address, message.from.name),
    to: message.to,
    ...(message.cc?.length ? { cc: message.cc } : {}),
    ...(message.bcc?.length ? { bcc: message.bcc } : {}),
    subject: message.subject,
    text_body: message.text,
    ...(message.html !== undefined ? { html_body: message.html } : {}),
    custom_headers: Object.entries(message.headers).map(([header, value]) => ({ header, value })),
    ...(attached.length
      ? {
        attachments: attached.map((item) => ({
          filename: item.filename,
          fileblob: base64(item.content),
          mimetype: item.type || "application/octet-stream",
        })),
      }
      : {}),
    // SMTP2GO uses an inline's filename as its Content-ID, which the HTML refers to.
    ...(inline.length
      ? {
        inlines: inline.map((item) => ({
          filename: item.contentId!.replace(/^<|>$/g, ""),
          fileblob: base64(item.content),
          mimetype: item.type || "application/octet-stream",
        })),
      }
      : {}),
  };
}

interface Smtp2goResponse {
  data?: {
    succeeded?: number;
    failed?: number;
    failures?: unknown[];
    email_id?: string;
    error?: string;
    error_code?: string;
  };
}

export async function smtp2goSend(apiKey: string, message: Smtp2goMessage, fetcher: Fetch = fetch): Promise<void> {
  let response: Response;
  try {
    response = await fetcher(SMTP2GO_SEND_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Smtp2go-Api-Key": apiKey,
      },
      body: JSON.stringify(smtp2goPayload(message)),
    });
  } catch (error) {
    throw new Error(`Couldn't reach SMTP2GO: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = (await response.json().catch(() => null)) as Smtp2goResponse | null;
  const data = body?.data;
  if (response.status === 401) throw new Error("SMTP2GO rejected the API key. Check it in Settings > Sending.");
  if (!response.ok || data?.error) {
    const detail = data?.error ?? `HTTP ${response.status}`;
    throw new Error(`SMTP2GO didn't send the email: ${detail}${data?.error_code ? ` (${data.error_code})` : ""}`);
  }
  if ((data?.failed ?? 0) > 0 || (data?.succeeded ?? 1) < 1) {
    const failures = (data?.failures ?? []).map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
    throw new Error(`SMTP2GO didn't send the email${failures.length ? `: ${failures.join("; ").slice(0, 300)}` : ""}`);
  }
}
