/**
 * Builds an RFC 5322 / MIME message from an OutgoingEmail, for sending
 * through an SMTP relay. Cloudflare Email Sending builds the message itself,
 * so this is only used on the SMTP path.
 *
 * Every part is 7-bit clean (quoted-printable text, base64 binaries, RFC 2047
 * headers), so the relay needs no 8BITMIME or SMTPUTF8 support.
 */
import type { OutgoingAttachment } from "./send.ts";

const CRLF = "\r\n";
const encoder = new TextEncoder();

export interface MimeMessageInput {
  from: { address: string; name?: string };
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  html?: string;
  attachments?: OutgoingAttachment[];
  messageId: string;
  date?: Date;
  replyTo?: string;
  /** Extra headers such as In-Reply-To, References and Auto-Submitted. */
  headers?: Record<string, string>;
}

/** A new Message-ID on the sender's own domain, angle brackets included. */
export function createMessageId(fromAddress: string): string {
  const domain = fromAddress.split("@").pop()?.trim() || "mailroom.invalid";
  return `<${crypto.randomUUID()}@${domain}>`;
}

export function buildMimeMessage(input: MimeMessageInput): string {
  const lines: string[] = [];
  const header = (name: string, value: string) => lines.push(foldHeader(`${name}: ${value}`));

  header("From", formatMailbox(input.from.address, input.from.name));
  if (input.to.length) header("To", input.to.map(formatAddressEntry).join(", "));
  if (input.cc?.length) header("Cc", input.cc.map(formatAddressEntry).join(", "));
  if (input.replyTo) header("Reply-To", formatAddressEntry(input.replyTo));
  header("Subject", encodeHeaderText(input.subject));
  header("Date", (input.date ?? new Date()).toUTCString().replace("GMT", "+0000"));
  header("Message-ID", input.messageId);
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    header(name, sanitizeHeaderValue(value));
  }
  header("MIME-Version", "1.0");

  const inline = (input.attachments ?? []).filter((item) => item.disposition === "inline" && item.contentId);
  const attached = (input.attachments ?? []).filter((item) => !inline.includes(item));

  let body = textPart("text/plain", input.text);
  if (input.html !== undefined) {
    let html = textPart("text/html", input.html);
    if (inline.length) html = multipart("related", [html, ...inline.map(attachmentPart)], 'type="text/html"');
    body = multipart("alternative", [body, html]);
  } else if (inline.length) {
    // Inline images without HTML have nothing to sit in; send them as attachments.
    attached.unshift(...inline);
  }
  if (attached.length) body = multipart("mixed", [body, ...attached.map(attachmentPart)]);

  return lines.join(CRLF) + CRLF + body.headers.join(CRLF) + CRLF + CRLF + body.content;
}

interface Part {
  headers: string[];
  content: string;
}

function textPart(type: string, text: string): Part {
  return {
    headers: [`Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: quoted-printable"],
    content: quotedPrintable(text),
  };
}

function attachmentPart(item: OutgoingAttachment): Part {
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(item.type) ? item.type : "application/octet-stream";
  const headers = [
    foldHeader(`Content-Type: ${type}; ${paramValue("name", item.filename)}`),
    "Content-Transfer-Encoding: base64",
    foldHeader(`Content-Disposition: ${item.disposition}; ${paramValue("filename", item.filename)}`),
  ];
  if (item.contentId) headers.push(`Content-ID: <${item.contentId.replace(/^<|>$/g, "")}>`);
  return { headers, content: base64Lines(bytesOf(item.content)) };
}

function multipart(subtype: string, parts: Part[], extra?: string): Part {
  const boundary = `=_mailroom_${crypto.randomUUID().replace(/-/g, "")}`;
  const content = parts
    .map((part) => `--${boundary}${CRLF}${part.headers.join(CRLF)}${CRLF}${CRLF}${part.content}${CRLF}`)
    .join("") + `--${boundary}--`;
  return {
    headers: [`Content-Type: multipart/${subtype}; boundary="${boundary}"${extra ? `; ${extra}` : ""}`],
    content,
  };
}

function bytesOf(content: OutgoingAttachment["content"]): Uint8Array {
  if (typeof content === "string") return encoder.encode(content);
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64Text(text: string): string {
  return base64(encoder.encode(text));
}

function base64Lines(bytes: Uint8Array): string {
  const encoded = base64(bytes);
  const lines: string[] = [];
  for (let i = 0; i < encoded.length; i += 76) lines.push(encoded.slice(i, i + 76));
  return lines.join(CRLF);
}

/** RFC 2045 quoted-printable with CRLF line breaks and soft breaks at 76 characters. */
export function quotedPrintable(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const bytes = encoder.encode(line);
    let current = "";
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i];
      const last = i === bytes.length - 1;
      let token: string;
      if ((byte === 0x20 || byte === 0x09) && last) token = byte === 0x20 ? "=20" : "=09";
      else if ((byte >= 33 && byte <= 126 && byte !== 61) || byte === 0x20 || byte === 0x09) {
        token = String.fromCharCode(byte);
      } else token = `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      // A leading dot is escaped so the line never reads as the SMTP end-of-data marker.
      if (current === "" && token === ".") token = "=2E";
      if (current.length + token.length > 75) {
        out.push(`${current}=`);
        current = "";
      }
      current += token;
    }
    out.push(current);
  }
  return out.join(CRLF);
}

const ASCII_PRINTABLE = /^[\x20-\x7e]*$/;

/** RFC 2047 encoded words for non-ASCII header text; ASCII passes through. */
export function encodeHeaderText(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (ASCII_PRINTABLE.test(clean)) return clean;
  const words: string[] = [];
  let chunk = "";
  for (const char of clean) {
    // 45 bytes of UTF-8 encode to 60 base64 characters, keeping each word under 75.
    if (encoder.encode(chunk + char).length > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${base64Text(word)}?=`).join(" ");
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function formatMailbox(address: string, name?: string): string {
  const cleanAddress = sanitizeHeaderValue(address);
  const cleanName = name ? sanitizeHeaderValue(name) : "";
  if (!cleanName) return cleanAddress;
  if (!ASCII_PRINTABLE.test(cleanName)) return `${encodeHeaderText(cleanName)} <${cleanAddress}>`;
  const quoted = /^[\w !#$%&'*+\-/=?^`{|}~]*$/.test(cleanName)
    ? cleanName
    : `"${cleanName.replace(/["\\]/g, "\\$&")}"`;
  return `${quoted} <${cleanAddress}>`;
}

/** Accepts "addr" or "Name <addr>" entries. */
function formatAddressEntry(entry: string): string {
  const match = entry.match(/^\s*"?(.*?)"?\s*<([^<>]+)>\s*$/);
  return match ? formatMailbox(match[2], match[1]) : sanitizeHeaderValue(entry);
}

/** The bare address of an "addr" or "Name <addr>" entry, for the SMTP envelope. */
export function envelopeAddress(entry: string): string {
  const match = entry.match(/<([^<>]+)>\s*$/);
  return (match ? match[1] : entry).trim();
}

function paramValue(name: string, value: string): string {
  const clean = sanitizeHeaderValue(value) || "attachment";
  if (ASCII_PRINTABLE.test(clean)) return `${name}="${clean.replace(/["\\]/g, "\\$&")}"`;
  const encoded = Array.from(encoder.encode(clean), (byte) =>
    /[A-Za-z0-9!#$&+\-.^_`|~]/.test(String.fromCharCode(byte))
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("");
  return `${name}*=UTF-8''${encoded}`;
}

/** Folds a header line at spaces so no line runs past 78 characters where possible. */
export function foldHeader(line: string): string {
  if (line.length <= 78) return line;
  const out: string[] = [];
  let rest = line;
  while (rest.length > 78) {
    let cut = rest.lastIndexOf(" ", 78);
    if (cut <= 0) cut = rest.indexOf(" ", 78);
    if (cut <= 0) break;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  out.push(rest);
  return out.join(CRLF);
}
