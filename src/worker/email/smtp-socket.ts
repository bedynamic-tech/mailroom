/** Opens SMTP connections with Workers TCP sockets. Imported lazily by send.ts. */
import { connect } from "cloudflare:sockets";
import type { SmtpConnect, SmtpSocket } from "./smtp.ts";

export const connectSmtp: SmtpConnect = (address, options) =>
  connect(address, options) as unknown as SmtpSocket;
