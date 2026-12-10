/** Settings for how outbound mail is sent, shared by the API and the web app. */

export type SendMethod = "cloudflare" | "smtp";
export type SmtpSecurity = "tls" | "starttls";

export interface SendingSettings {
  method: SendMethod;
  smtp: {
    host: string;
    port: number;
    security: SmtpSecurity;
    username: string;
    /** Whether a password is saved. The password itself is never sent to the browser. */
    password_set: boolean;
  };
  /** Whether this deployment has the Cloudflare Email Sending binding. */
  cloudflare_available: boolean;
}

export interface SendingSettingsInput {
  method: SendMethod;
  host?: string;
  port?: number;
  security?: SmtpSecurity;
  username?: string;
  /** Leave empty to keep the saved password. */
  password?: string;
}

export const DEFAULT_SMTP_PORT: Record<SmtpSecurity, number> = { tls: 465, starttls: 587 };

const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export function isSendMethod(value: unknown): value is SendMethod {
  return value === "cloudflare" || value === "smtp";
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
