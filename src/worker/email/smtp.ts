/**
 * A small SMTP client for sending through a relay (RFC 5321, AUTH per
 * RFC 4954). It runs over Workers TCP sockets, which reach any port except
 * 25, so relays are used on 465 (implicit TLS) or 587 (STARTTLS).
 *
 * The socket is passed in, so tests can drive the conversation without a
 * network.
 */
import { base64Text } from "./mime.ts";

export type SmtpSecurity = "tls" | "starttls";

export interface SmtpConfig {
  host: string;
  port: number;
  security: SmtpSecurity;
  username: string;
  password: string;
}

/** The subset of a Workers Socket the client uses. */
export interface SmtpSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  startTls(): SmtpSocket;
  close(): Promise<void>;
}

export type SmtpConnect = (
  address: { hostname: string; port: number },
  options: { secureTransport: "on" | "starttls"; allowHalfOpen: boolean },
) => SmtpSocket;

export interface SmtpEnvelope {
  from: string;
  recipients: string[];
  /** The full message, CRLF line endings, 7-bit clean. */
  data: string;
}

export class SmtpError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "SmtpError";
    this.code = code;
  }
}

const TIMEOUT_MS = 30_000;
const encoder = new TextEncoder();

interface Reply {
  code: number;
  lines: string[];
}

class Connection {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buffer = "";
  private decoder = new TextDecoder();

  socket: SmtpSocket;
  /** Set once STARTTLS has been accepted, so a later failure can be explained. */
  upgraded = false;

  constructor(socket: SmtpSocket) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  async upgrade(): Promise<void> {
    this.reader.releaseLock();
    this.writer.releaseLock();
    // No options: Workers rejects expectedServerHostname here, and the
    // certificate is already checked against the host given to connect().
    this.socket = this.socket.startTls();
    this.upgraded = true;
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
    this.buffer = "";
    this.decoder = new TextDecoder();
  }

  async write(text: string): Promise<void> {
    await this.writer.write(encoder.encode(text));
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const end = this.buffer.indexOf("\r\n");
      if (end >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        return line;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new SmtpError("The SMTP server closed the connection");
      this.buffer += this.decoder.decode(value, { stream: true });
    }
  }

  async reply(): Promise<Reply> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.readLine();
      const match = line.match(/^(\d{3})([ -])?(.*)$/);
      if (!match) throw new SmtpError(`Unexpected SMTP reply: ${line.slice(0, 200)}`);
      lines.push(match[3] ?? "");
      if (match[2] !== "-") return { code: Number(match[1]), lines };
    }
  }

  async command(line: string, expect: number[], redacted?: string): Promise<Reply> {
    await this.write(`${line}\r\n`);
    return this.expect(expect, redacted ?? line);
  }

  async expect(codes: number[], what: string): Promise<Reply> {
    const reply = await this.reply();
    if (!codes.includes(reply.code)) {
      const text = reply.lines.join(" ").trim().slice(0, 300);
      throw new SmtpError(`${describe(what)} failed: ${reply.code} ${text}`.trim(), reply.code);
    }
    return reply;
  }

  async close(): Promise<void> {
    try {
      this.reader.releaseLock();
      this.writer.releaseLock();
    } catch {
      // Locks may already be gone after an error.
    }
    await this.socket.close().catch(() => undefined);
  }
}

function describe(command: string): string {
  const verb = command.split(/[\s:]/)[0]?.toUpperCase() ?? "";
  switch (verb) {
    case "GREETING": return "Connecting to the SMTP server";
    case "EHLO": return "The SMTP greeting";
    case "STARTTLS": return "Starting TLS";
    case "AUTH": return "Signing in to the SMTP server";
    case "MAIL": return "The sender address";
    case "RCPT": return `Recipient ${command.match(/<([^>]*)>/)?.[1] ?? ""}`.trim();
    case "DATA": return "Sending the message";
    default: return "The SMTP server";
  }
}

/** Escapes lines that start with a dot (RFC 5321 4.5.2) and ends the data. */
export function dotStuff(data: string): string {
  const normalized = data.replace(/\r?\n/g, "\r\n");
  const stuffed = normalized.replace(/(^|\r\n)\./g, "$1..");
  return `${stuffed}${stuffed.endsWith("\r\n") ? "" : "\r\n"}.\r\n`;
}

function capabilities(reply: Reply): string[] {
  return reply.lines.slice(1).map((line) => line.trim().toUpperCase());
}

function authMechanisms(caps: string[]): string[] {
  const line = caps.find((cap) => cap.startsWith("AUTH ") || cap.startsWith("AUTH="));
  return line ? line.slice(5).split(/\s+/) : [];
}

async function withTimeout<T>(work: Promise<T>, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new SmtpError("The SMTP server did not answer in time"));
    }, TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Connects, signs in and, when an envelope is given, sends it. Without an
 * envelope it only checks the connection and the credentials.
 */
export async function smtpSend(
  connect: SmtpConnect,
  config: SmtpConfig,
  envelope?: SmtpEnvelope,
): Promise<void> {
  const socket = connect(
    { hostname: config.host, port: config.port },
    { secureTransport: config.security === "tls" ? "on" : "starttls", allowHalfOpen: false },
  );
  const connection = new Connection(socket);
  try {
    await withTimeout(converse(connection, config, envelope), () => {
      void connection.close();
    });
  } catch (error) {
    if (error instanceof SmtpError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (connection.upgraded) {
      throw new SmtpError(
        `Starting TLS with ${config.host}:${config.port} failed: ${message.replace(/\.$/, "")}. Try TLS on port 465.`,
      );
    }
    throw new SmtpError(`Couldn't reach ${config.host}:${config.port}: ${message}`);
  } finally {
    await connection.close();
  }
}

async function converse(connection: Connection, config: SmtpConfig, envelope?: SmtpEnvelope) {
  const helo = envelope?.from.split("@").pop() || "mailroom.local";
  await connection.expect([220], "GREETING");
  let hello = await connection.command(`EHLO ${helo}`, [250]);

  if (config.security === "starttls") {
    if (!capabilities(hello).some((cap) => cap === "STARTTLS")) {
      throw new SmtpError("The SMTP server doesn't offer STARTTLS on this port. Try TLS on port 465.");
    }
    await connection.command("STARTTLS", [220]);
    await connection.upgrade();
    hello = await connection.command(`EHLO ${helo}`, [250]);
  }

  if (config.username) {
    const mechanisms = authMechanisms(capabilities(hello));
    if (mechanisms.includes("PLAIN") || !mechanisms.includes("LOGIN")) {
      await connection.command(
        `AUTH PLAIN ${base64Text(`\u0000${config.username}\u0000${config.password}`)}`,
        [235],
        "AUTH PLAIN",
      );
    } else {
      await connection.command("AUTH LOGIN", [334]);
      await connection.command(base64Text(config.username), [334], "AUTH username");
      await connection.command(base64Text(config.password), [235], "AUTH password");
    }
  }

  if (envelope) {
    await connection.command(`MAIL FROM:<${envelope.from}>`, [250]);
    for (const recipient of envelope.recipients) {
      await connection.command(`RCPT TO:<${recipient}>`, [250, 251]);
    }
    await connection.command("DATA", [354]);
    await connection.write(dotStuff(envelope.data));
    await connection.expect([250], "DATA");
  }

  await connection.command("QUIT", [221]).catch(() => undefined);
}
