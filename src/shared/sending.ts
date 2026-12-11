/** Settings for how outbound mail is sent, shared by the API and the web app. */

export type SendMethod = "cloudflare" | "smtp";
export type SmtpSecurity = "tls" | "starttls";
/** How Mailroom signs in to the relay: an SMTP login or a vendor API key. */
export type RelayAuth = "login" | "api_key";
export type ApiProvider = "smtp2go" | "postmark" | "mailgun" | "sendgrid" | "resend" | "brevo";
export type MailgunRegion = "us" | "eu";

export const API_PROVIDERS: { id: ApiProvider; label: string; keyLabel: string; hint: string }[] = [
  { id: "smtp2go", label: "SMTP2GO", keyLabel: "API key", hint: "Sending > API Keys, with permission to send email." },
  { id: "postmark", label: "Postmark", keyLabel: "Server API token", hint: "Your server's API Tokens tab." },
  { id: "mailgun", label: "Mailgun", keyLabel: "API key", hint: "A sending or account API key, plus the sending domain." },
  { id: "sendgrid", label: "SendGrid", keyLabel: "API key", hint: "Settings > API Keys, with Mail Send access." },
  { id: "resend", label: "Resend", keyLabel: "API key", hint: "API Keys, with sending access." },
  { id: "brevo", label: "Brevo", keyLabel: "API key", hint: "SMTP & API > API Keys. Inline images arrive as attachments." },
];

export interface SendingSettings {
  method: SendMethod;
  auth: RelayAuth;
  smtp: {
    host: string;
    port: number;
    security: SmtpSecurity;
    username: string;
    /** Whether a password is saved. The password itself is never sent to the browser. */
    password_set: boolean;
  };
  api: {
    provider: ApiProvider;
    /** Whether a key is saved for this provider. The key itself is never sent to the browser. */
    api_key_set: boolean;
    /** The last four characters of the saved key, so the person can tell which key it is. */
    key_hint: string | null;
    domain: string;
    region: MailgunRegion;
  };
  /** Whether this deployment has the Cloudflare Email Sending binding. */
  cloudflare_available: boolean;
}

export interface SendingSettingsInput {
  method: SendMethod;
  auth?: RelayAuth;
  host?: string;
  port?: number;
  security?: SmtpSecurity;
  username?: string;
  /** Leave empty to keep the saved password. */
  password?: string;
  provider?: ApiProvider;
  /** Leave empty to keep the saved key (same provider only). */
  api_key?: string;
  /** Mailgun sending domain. */
  domain?: string;
  /** Mailgun region. */
  region?: MailgunRegion;
}

export const DEFAULT_SMTP_PORT: Record<SmtpSecurity, number> = { tls: 465, starttls: 587 };

const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function isSendMethod(value: unknown): value is SendMethod {
  return value === "cloudflare" || value === "smtp";
}

export function isRelayAuth(value: unknown): value is RelayAuth {
  return value === "login" || value === "api_key";
}

export function isApiProvider(value: unknown): value is ApiProvider {
  return API_PROVIDERS.some((provider) => provider.id === value);
}

export function isSmtpSecurity(value: unknown): value is SmtpSecurity {
  return value === "tls" || value === "starttls";
}

export interface ValidSmtpFields {
  host: string;
  port: number;
  security: SmtpSecurity;
  username: string;
  password: string | null;
}

/**
 * Checks SMTP fields typed in Settings. A null password means "keep the
 * saved one". Returns an error a person can act on.
 */
export function validateSmtpFields(input: Partial<SendingSettingsInput>): ValidSmtpFields | { error: string } {
  const host = typeof input.host === "string" ? input.host.trim() : "";
  if (!HOST_PATTERN.test(host)) return { error: "Enter the SMTP server's host name, like smtp.example.com" };
  if (!isSmtpSecurity(input.security)) return { error: "Choose TLS or STARTTLS" };
  const port = input.port === undefined ? DEFAULT_SMTP_PORT[input.security] : Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "Enter a port between 1 and 65535" };
  if (port === 25) {
    return { error: "Cloudflare Workers can't connect on port 25. Use 465 with TLS or 587 with STARTTLS." };
  }
  const username = typeof input.username === "string" ? input.username.trim() : "";
  if (!username || username.length > 320 || /[\r\n\0]/.test(username)) return { error: "Enter the SMTP username" };
  const password = typeof input.password === "string" && input.password !== "" ? input.password : null;
  if (password !== null && (password.length > 1024 || /[\r\n\0]/.test(password))) {
    return { error: "That password can't be used" };
  }
  return { host: host.toLowerCase(), port, security: input.security, username, password };
}

/** Checks a typed API key. Null means "keep the saved one". */
export function validateApiKey(value: unknown): string | null | { error: string } {
  if (typeof value !== "string" || value.trim() === "") return null;
  const key = value.trim();
  if (key.length > 200 || !/^[\x21-\x7e]+$/.test(key)) return { error: "That API key can't be used" };
  return key;
}

/** Checks a Mailgun sending domain. */
export function validateDomain(value: unknown): string | { error: string } {
  const domain = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!HOST_PATTERN.test(domain) || !domain.includes(".")) {
    return { error: "Enter your Mailgun sending domain, like mg.example.com" };
  }
  return domain;
}
