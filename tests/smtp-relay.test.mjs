import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { buildMimeMessage, encodeHeaderText, quotedPrintable } from "../src/worker/email/mime.ts";
import { dotStuff, smtpSend } from "../src/worker/email/smtp.ts";
import { sendEmail, loadSmtpRelay } from "../src/worker/email/send.ts";
import { buildApiRequest, sendViaApi } from "../src/worker/email/relay-api.ts";
import { validateSmtpFields } from "../src/shared/sending.ts";

/**
 * A scripted SMTP server behind a fake Workers socket. `options` tweak its
 * answers; `log` records every command and the DATA it received.
 */
function fakeServer(options = {}) {
  const log = { commands: [], data: "", tls: false, closed: false, hostname: null };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function socket(secure, greeting) {
    let controller;
    const readable = new ReadableStream({
      start(c) {
        controller = c;
        if (greeting) c.enqueue(encoder.encode(greeting));
      },
    });
    const send = (text) => controller.enqueue(encoder.encode(text));
    let pending = "";
    let inData = false;
    const writable = new WritableStream({
      write(chunk) {
        pending += decoder.decode(chunk);
        for (;;) {
          if (inData) {
            const end = pending.indexOf("\r\n.\r\n");
            if (end < 0) return;
            log.data = pending.slice(0, end + 2);
            pending = pending.slice(end + 5);
            inData = false;
            send(options.rejectData ? "554 5.7.1 Message rejected\r\n" : "250 2.0.0 Ok: queued\r\n");
            continue;
          }
          const end = pending.indexOf("\r\n");
          if (end < 0) return;
          const line = pending.slice(0, end);
          pending = pending.slice(end + 2);
          log.commands.push(line);
          const verb = line.split(/[ :]/)[0].toUpperCase();
          if (verb === "EHLO") {
            const caps = [];
            if (!secure && !options.noStartTls) caps.push("STARTTLS");
            caps.push(options.auth ?? "AUTH PLAIN LOGIN");
            send(`250-relay.test Hello\r\n${caps.map((cap, i) => `250${i === caps.length - 1 ? " " : "-"}${cap}\r\n`).join("")}`);
          } else if (verb === "STARTTLS") send("220 Ready to start TLS\r\n");
          else if (verb === "AUTH") {
            if (line.startsWith("AUTH LOGIN")) send("334 VXNlcm5hbWU6\r\n");
            else send(options.badAuth ? "535 5.7.8 Authentication failed\r\n" : "235 2.7.0 Authenticated\r\n");
          } else if (log.commands.at(-2) === "AUTH LOGIN") send("334 UGFzc3dvcmQ6\r\n");
          else if (log.commands.at(-3) === "AUTH LOGIN") send("235 2.7.0 Authenticated\r\n");
          else if (verb === "MAIL") send("250 2.1.0 Ok\r\n");
          else if (verb === "RCPT") {
            send(options.rejectRecipient && line.includes(options.rejectRecipient)
              ? "550 5.1.1 User unknown\r\n"
              : "250 2.1.5 Ok\r\n");
          } else if (verb === "DATA") {
            inData = true;
            send("354 End data with <CR><LF>.<CR><LF>\r\n");
          } else if (verb === "QUIT") {
            send("221 Bye\r\n");
            controller.close();
          } else send("500 Unknown\r\n");
        }
      },
    });
    return {
      readable,
      writable,
      startTls(...args) {
        log.tls = true;
        log.startTlsArgs = args;
        return socket(true);
      },
      async close() { log.closed = true; },
    };
  }

  const connect = (address, connectOptions) => {
    log.address = address;
    log.secureTransport = connectOptions.secureTransport;
    return socket(connectOptions.secureTransport === "on", "220 relay.test ESMTP\r\n");
  };
  return { connect, log };
}

const config = { host: "smtp.relay.test", port: 587, security: "starttls", username: "user@acme.com", password: "s3cret" };

test("STARTTLS relay: upgrades, signs in with PLAIN and sends the envelope", async () => {
  const server = fakeServer();
  await smtpSend(server.connect, config, {
    from: "help@acme.com",
    recipients: ["jane@customer.org", "boss@acme.com"],
    data: "Subject: Hi\r\n\r\n.leading dot\r\nbody\r\n",
  });
  assert.equal(server.log.secureTransport, "starttls");
  assert.equal(server.log.tls, true);
  // Workers rejects startTls options such as expectedServerHostname.
  assert.deepEqual(server.log.startTlsArgs, []);
  assert.deepEqual(server.log.commands.map((line) => line.split(" ")[0]), [
    "EHLO", "STARTTLS", "EHLO", "AUTH", "MAIL", "RCPT", "RCPT", "DATA", "QUIT",
  ]);
  const auth = server.log.commands.find((line) => line.startsWith("AUTH PLAIN "));
  assert.equal(Buffer.from(auth.slice(11), "base64").toString(), "\0user@acme.com\0s3cret");
  assert.ok(server.log.commands.includes("MAIL FROM:<help@acme.com>"));
  assert.match(server.log.data, /\r\n\.\.leading dot\r\n/);
  assert.equal(server.log.closed, true);
});

test("implicit TLS relay uses AUTH LOGIN when PLAIN is not offered", async () => {
  const server = fakeServer({ auth: "AUTH LOGIN" });
  await smtpSend(server.connect, { ...config, port: 465, security: "tls" });
  assert.equal(server.log.secureTransport, "on");
  assert.equal(server.log.tls, false);
  assert.deepEqual(server.log.commands.slice(1, 4), [
    "AUTH LOGIN",
    Buffer.from("user@acme.com").toString("base64"),
    Buffer.from("s3cret").toString("base64"),
  ]);
});

test("a wrong password is reported without echoing credentials", async () => {
  const server = fakeServer({ badAuth: true });
  await assert.rejects(smtpSend(server.connect, config), (error) => {
    assert.match(error.message, /Signing in to the SMTP server failed: 535/);
    assert.doesNotMatch(error.message, /s3cret|c2VjcmV0/);
    return true;
  });
});

test("STARTTLS missing on the port is explained", async () => {
  const server = fakeServer({ noStartTls: true });
  await assert.rejects(smtpSend(server.connect, config), /doesn't offer STARTTLS/);
});

test("a rejected recipient fails the send and names the address", async () => {
  const server = fakeServer({ rejectRecipient: "nobody@" });
  await assert.rejects(
    smtpSend(server.connect, config, { from: "help@acme.com", recipients: ["nobody@acme.com"], data: "x\r\n" }),
    /Recipient nobody@acme.com failed: 550/,
  );
});

test("dot stuffing escapes leading dots and terminates data", () => {
  assert.equal(dotStuff(".a\nb\r\n.c"), "..a\r\nb\r\n..c\r\n.\r\n");
});

test("quoted-printable keeps lines short and 7-bit", () => {
  const qp = quotedPrintable(`Café ${"x".repeat(100)} \n.dot`);
  for (const line of qp.split("\r\n")) assert.ok(line.length <= 76, line);
  assert.match(qp, /^Caf=C3=A9 x/);
  assert.match(qp, /\r\n=2Edot$/);
  assert.match(quotedPrintable("trailing "), /=20$/);
});

test("non-ASCII subjects become RFC 2047 encoded words", () => {
  assert.equal(encodeHeaderText("Plain subject"), "Plain subject");
  const encoded = encodeHeaderText("Résumé attached");
  assert.match(encoded, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
});

test("MIME message nests text, HTML, inline images and attachments", () => {
  const message = buildMimeMessage({
    from: { address: "help@acme.com", name: "Acme Support" },
    to: ["jane@customer.org"],
    cc: ["Bob Smith <bob@customer.org>"],
    subject: "Re: Order",
    text: "Hello",
    html: '<p>Hello <img src="cid:logo@acme"></p>',
    attachments: [
      { content: new Uint8Array([1, 2, 3]), filename: "logo.png", type: "image/png", disposition: "inline", contentId: "logo@acme" },
      { content: "a,b\n", filename: "résumé.csv", type: "text/csv", disposition: "attachment" },
    ],
    messageId: "<abc@acme.com>",
    headers: { "In-Reply-To": "<prev@customer.org>", References: "<root@customer.org> <prev@customer.org>" },
  });
  assert.match(message, /^From: Acme Support <help@acme\.com>\r\n/);
  assert.match(message, /\r\nCc: Bob Smith <bob@customer\.org>\r\n/);
  assert.match(message, /\r\nMessage-ID: <abc@acme\.com>\r\n/);
  assert.match(message, /\r\nIn-Reply-To: <prev@customer\.org>\r\n/);
  assert.doesNotMatch(message, /^Bcc:/m);
  const mixed = message.indexOf("multipart/mixed");
  const alternative = message.indexOf("multipart/alternative");
  const related = message.indexOf("multipart/related");
  assert.ok(mixed > 0 && alternative > mixed && related > alternative);
  assert.match(message, /Content-ID: <logo@acme>/);
  assert.match(message, /Content-Disposition: inline; filename="logo\.png"/);
  assert.match(message, /filename\*=UTF-8''r%C3%A9sum%C3%A9\.csv/);
  assert.match(message, /\r\nAQID\r\n/);
  assert.ok(/^[\x00-\x7f]*$/.test(message), "message is 7-bit");
});

function settingsDb(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const file of readdirSync("migrations").filter((file) => file.endsWith(".sql")).sort()) {
    db.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async run() { db.prepare(sql).run(...args); return { meta: {} }; },
  });
  return { db, DB: { prepare: statement } };
}

test("sendEmail keeps using Cloudflare by default", async (t) => {
  const { DB } = settingsDb(t);
  assert.equal(await loadSmtpRelay({ DB }), null);
  let sent = null;
  const EMAIL = { async send(message) { sent = message; return { messageId: "cf-123" }; } };
  const result = await sendEmail({ DB, EMAIL }, {
    from: { address: "help@acme.com" }, to: ["jane@customer.org"], subject: "Hi", text: "Hello",
  });
  assert.equal(result.messageId, "<cf-123>");
  assert.equal(sent.subject, "Hi");
});

test("sendEmail goes through the SMTP relay when Settings choose it", async (t) => {
  const { db, DB } = settingsDb(t);
  db.exec(`UPDATE global_settings SET send_method = 'smtp', smtp_host = 'smtp.relay.test', smtp_port = 587,
    smtp_security = 'starttls', smtp_username = 'user@acme.com', smtp_password = 's3cret' WHERE id = 1`);
  const server = fakeServer();
  const EMAIL = { async send() { throw new Error("Cloudflare should not be used"); } };
  const result = await sendEmail({ DB, EMAIL, SMTP_CONNECT: server.connect }, {
    from: { address: "help@acme.com", name: "Acme" },
    to: ["jane@customer.org"],
    cc: ["bob@customer.org"],
    bcc: ["audit@acme.com"],
    subject: "Re: Order",
    text: "Hello",
    inReplyTo: "<prev@customer.org>",
    references: ["<root@customer.org>", "<prev@customer.org>"],
    attemptId: "attempt-1",
  });
  assert.match(result.messageId, /^<[0-9a-f-]{36}@acme\.com>$/);
  assert.deepEqual(
    server.log.commands.filter((line) => line.startsWith("RCPT")),
    ["RCPT TO:<jane@customer.org>", "RCPT TO:<bob@customer.org>", "RCPT TO:<audit@acme.com>"],
  );
  assert.ok(server.log.data.includes(`Message-ID: ${result.messageId}`));
  assert.match(server.log.data, /In-Reply-To: <prev@customer\.org>/);
  assert.match(server.log.data, /References: <root@customer\.org> <prev@customer\.org>/);
  assert.match(server.log.data, /X-Mailroom-Attempt: attempt-1/);
  assert.doesNotMatch(server.log.data, /audit@acme\.com/);
});

test("SMTP fields are validated with actionable errors", () => {
  assert.deepEqual(validateSmtpFields({ host: "SMTP.Example.com", security: "starttls", username: "u", password: "p" }), {
    host: "smtp.example.com", port: 587, security: "starttls", username: "u", password: "p",
  });
  assert.equal(validateSmtpFields({ host: "smtp.example.com", security: "tls", username: "u" }).password, null);
  assert.match(validateSmtpFields({ host: "smtp.example.com", port: 25, security: "starttls", username: "u" }).error, /port 25/);
  assert.match(validateSmtpFields({ host: "bad host", security: "tls", username: "u" }).error, /host name/);
  assert.match(validateSmtpFields({ host: "smtp.example.com", security: "tls", username: "" }).error, /username/);
});

test("a failure after STARTTLS is reported as a TLS problem", async () => {
  const server = fakeServer();
  const connect = (address, options) => {
    const socket = server.connect(address, options);
    return {
      ...socket,
      startTls() {
        const broken = new ReadableStream({ start(c) { c.error(new Error("Stream was cancelled.")); } });
        return { readable: broken, writable: new WritableStream(), startTls() {}, async close() {} };
      },
    };
  };
  await assert.rejects(smtpSend(connect, config), /Starting TLS with smtp\.relay\.test:587 failed: Stream was cancelled\. Try TLS on port 465/);
});

test("a connection that fails before the greeting is retried once", async () => {
  const server = fakeServer();
  let calls = 0;
  const flaky = (address, options) => {
    calls += 1;
    if (calls === 1) {
      return {
        opened: Promise.reject(new Error("Stream was cancelled.")),
        readable: new ReadableStream(),
        writable: new WritableStream(),
        startTls() {},
        async close() {},
      };
    }
    return server.connect(address, options);
  };
  await smtpSend(flaky, { ...config, port: 465, security: "tls" });
  assert.equal(calls, 2);
  assert.ok(server.log.commands.some((line) => line.startsWith("AUTH PLAIN")));
});

test("a connection that keeps failing names the step and the setting to check", async () => {
  let calls = 0;
  const down = () => {
    calls += 1;
    return {
      opened: Promise.reject(new Error("Stream was cancelled.")),
      readable: new ReadableStream(),
      writable: new WritableStream(),
      startTls() {},
      async close() {},
    };
  };
  await assert.rejects(
    smtpSend(down, { ...config, port: 465, security: "tls" }),
    /Couldn't open a TLS connection to smtp\.relay\.test:465: Stream was cancelled\. Check the host/,
  );
  assert.equal(calls, 2);
});

test("sendEmail goes through the SMTP2GO API when Settings choose an API key", async (t) => {
  const { db, DB } = settingsDb(t);
  db.exec(`UPDATE global_settings SET send_method = 'smtp', relay_auth = 'api_key', relay_provider = 'smtp2go',
    relay_api_key = 'api-KEY123' WHERE id = 1`);
  assert.equal(await loadSmtpRelay({ DB }), null);
  let request = null;
  const RELAY_FETCH = async (url, init) => {
    request = { url, init, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ data: { succeeded: 1, failed: 0, failures: [], email_id: "x" } }));
  };
  const EMAIL = { async send() { throw new Error("Cloudflare should not be used"); } };
  const result = await sendEmail({ DB, EMAIL, RELAY_FETCH }, { ...richMail });
  assert.equal(request.url, "https://api.smtp2go.com/v3/email/send");
  assert.equal(request.init.headers["X-Smtp2go-Api-Key"], "api-KEY123");
  assert.equal(request.body.api_key, undefined);
  assert.equal(request.body.sender, "Acme Support <help@acme.com>");
  assert.deepEqual(request.body.bcc, ["audit@acme.com"]);
  assert.deepEqual(request.body.inlines, [{ filename: "logo@acme", fileblob: "AQID", mimetype: "image/png" }]);
  assert.deepEqual(request.body.attachments, [{ filename: "r.csv", fileblob: "YSxi", mimetype: "text/csv" }]);
  // With Bcc, the JSON endpoint carries only standard threading headers.
  const headers = Object.fromEntries(request.body.custom_headers.map((item) => [item.header, item.value]));
  assert.deepEqual(Object.keys(headers).sort(), ["In-Reply-To", "Reply-To"]);
  assert.equal(headers["In-Reply-To"], "<prev@customer.org>");
  assert.match(result.messageId, /@acme\.com>$/);
});

test("SMTP2GO without Bcc sends Mailroom's exact MIME message", async () => {
  const { url, init } = buildApiRequest({ provider: "smtp2go", apiKey: "k" }, { ...apiMessage, bcc: undefined });
  assert.equal(url, "https://api.smtp2go.com/v3/email/mime");
  assert.equal(init.headers["X-Smtp2go-Api-Key"], "k");
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body), ["mime_email"]);
  const mime = Buffer.from(body.mime_email, "base64").toString();
  assert.match(mime, /\r\nMessage-ID: <id@acme\.com>\r\n/);
  assert.match(mime, /\r\nIn-Reply-To: <prev@customer\.org>\r\n/);
  assert.match(mime, /Content-ID: <logo@acme>/);
});

test("a rejected SMTP2GO JSON request names the fields it sent, never values", async () => {
  const fetcher = async () => new Response(JSON.stringify({ data: { error: "An error occurred processing the json data" } }), { status: 400 });
  await assert.rejects(sendViaApi({ provider: "smtp2go", apiKey: "secret-key" }, apiMessage, fetcher), (error) => {
    assert.match(error.message, /sent email\/send with sender, to, cc, bcc, subject, text_body, html_body, custom_headers, attachments, inlines; headers Reply-To, In-Reply-To/);
    assert.doesNotMatch(error.message, /secret-key|jane@customer/);
    return true;
  });
});

test("migration 0041 carries an SMTP2GO key saved by 0040 over", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const files = readdirSync("migrations").filter((file) => file.endsWith(".sql")).sort();
  for (const file of files.filter((file) => file < "0041")) db.exec(readFileSync(`migrations/${file}`, "utf8"));
  db.exec("UPDATE global_settings SET send_method = 'smtp', smtp_transport = 'smtp2go_api', smtp2go_api_key = 'k' WHERE id = 1");
  for (const file of files.filter((file) => file >= "0041")) db.exec(readFileSync(`migrations/${file}`, "utf8"));
  assert.deepEqual({ ...db.prepare("SELECT relay_auth, relay_provider, relay_api_key FROM global_settings").get() },
    { relay_auth: "api_key", relay_provider: "smtp2go", relay_api_key: "k" });
});

const richMail = {
  from: { address: "help@acme.com", name: "Acme Support" },
  to: ["jane@customer.org"],
  cc: ["Bob <bob@customer.org>"],
  bcc: ["audit@acme.com"],
  subject: "Re: Order",
  text: "Hello",
  html: '<p>Hi <img src="cid:logo@acme"></p>',
  replyTo: "support@acme.com",
  attachments: [
    { content: new Uint8Array([1, 2, 3]), filename: "logo.png", type: "image/png", disposition: "inline", contentId: "logo@acme" },
    { content: "a,b", filename: "r.csv", type: "text/csv", disposition: "attachment" },
  ],
  inReplyTo: "<prev@customer.org>",
};
const apiMessage = {
  ...richMail,
  messageId: "<id@acme.com>",
  headers: { "In-Reply-To": "<prev@customer.org>" },
};

test("Postmark request carries the token, recipients, headers and inline images", () => {
  const { url, init } = buildApiRequest({ provider: "postmark", apiKey: "pm" }, apiMessage);
  const body = JSON.parse(init.body);
  assert.equal(url, "https://api.postmarkapp.com/email");
  assert.equal(init.headers["X-Postmark-Server-Token"], "pm");
  assert.equal(body.Bcc, "audit@acme.com");
  assert.equal(body.ReplyTo, "support@acme.com");
  assert.deepEqual(body.Headers[0], { Name: "Message-ID", Value: "<id@acme.com>" });
  assert.equal(body.Attachments[0].ContentID, "cid:logo@acme");
  assert.equal(body.Attachments[1].ContentID, undefined);
});

test("SendGrid request uses bare addresses and inline content ids", () => {
  const { url, init } = buildApiRequest({ provider: "sendgrid", apiKey: "sg" }, apiMessage);
  const body = JSON.parse(init.body);
  assert.equal(url, "https://api.sendgrid.com/v3/mail/send");
  assert.equal(init.headers.Authorization, "Bearer sg");
  assert.deepEqual(body.personalizations[0].cc, [{ email: "bob@customer.org" }]);
  assert.deepEqual(body.personalizations[0].bcc, [{ email: "audit@acme.com" }]);
  assert.deepEqual(body.from, { email: "help@acme.com", name: "Acme Support" });
  assert.equal(body.attachments[0].content_id, "logo@acme");
  assert.equal(body.attachments[0].disposition, "inline");
  assert.equal(body.headers["Message-ID"], "<id@acme.com>");
});

test("Resend and Brevo requests", () => {
  const resend = buildApiRequest({ provider: "resend", apiKey: "re" }, apiMessage);
  const rb = JSON.parse(resend.init.body);
  assert.equal(resend.url, "https://api.resend.com/emails");
  assert.equal(resend.init.headers.Authorization, "Bearer re");
  assert.equal(rb.reply_to, "support@acme.com");
  assert.equal(rb.attachments[0].content_id, "logo@acme");
  const brevo = buildApiRequest({ provider: "brevo", apiKey: "bv" }, apiMessage);
  const bb = JSON.parse(brevo.init.body);
  assert.equal(brevo.url, "https://api.brevo.com/v3/smtp/email");
  assert.equal(brevo.init.headers["api-key"], "bv");
  assert.deepEqual(bb.bcc, [{ email: "audit@acme.com" }]);
  assert.equal(bb.attachment.length, 2);
});

test("Mailgun sends Mailroom's own MIME with every recipient in the envelope", async () => {
  const { url, init } = buildApiRequest({ provider: "mailgun", apiKey: "mg", domain: "mg.acme.com", region: "eu" }, apiMessage);
  assert.equal(url, "https://api.eu.mailgun.net/v3/mg.acme.com/messages.mime");
  assert.equal(init.headers.Authorization, `Basic ${btoa("api:mg")}`);
  assert.equal(init.body.get("to"), "jane@customer.org,bob@customer.org,audit@acme.com");
  const mime = await init.body.get("message").text();
  assert.match(mime, /Message-ID: <id@acme\.com>/);
  assert.doesNotMatch(mime, /audit@acme\.com/);
});

test("relay API errors are reported", async () => {
  const message = { from: { address: "a@acme.com" }, to: ["b@c.org"], subject: "s", text: "t", messageId: "<m@acme.com>", headers: {} };
  const reply = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });
  await assert.rejects(sendViaApi({ provider: "smtp2go", apiKey: "k" }, message, reply({}, 401)), /SMTP2GO rejected the API key/);
  await assert.rejects(
    sendViaApi({ provider: "smtp2go", apiKey: "k" }, message, reply({ data: { error: "Sender not verified" } }, 400)),
    /SMTP2GO didn't send the email: Sender not verified/,
  );
  await assert.rejects(
    sendViaApi({ provider: "smtp2go", apiKey: "k" }, message, reply({ data: { succeeded: 0, failed: 1, failures: ["b@c.org"] } })),
    /didn't send the email: b@c\.org/,
  );
  await assert.rejects(
    sendViaApi({ provider: "sendgrid", apiKey: "k" }, message, reply({ errors: [{ message: "The from address does not match a verified Sender Identity" }] }, 403)),
    /SendGrid rejected the API key: The from address/,
  );
  await assert.rejects(
    sendViaApi({ provider: "postmark", apiKey: "k" }, message, reply({ ErrorCode: 300, Message: "Invalid email request" }, 422)),
    /Postmark didn't send the email: Invalid email request/,
  );
  await sendViaApi({ provider: "resend", apiKey: "k" }, message, reply({ id: "x" }));
});

const encryptionEnv = { SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };

test("saved secrets are AES-GCM encrypted and bound to their column", async () => {
  const { encryptSecret, decryptSecret, isEncrypted } = await import("../src/worker/secrets.ts");
  const sealed = await encryptSecret(encryptionEnv, "relay_api_key", "api-SECRET");
  assert.ok(isEncrypted(sealed));
  assert.doesNotMatch(sealed, /SECRET/);
  assert.notEqual(sealed, await encryptSecret(encryptionEnv, "relay_api_key", "api-SECRET"));
  assert.equal(await decryptSecret(encryptionEnv, "relay_api_key", sealed), "api-SECRET");
  await assert.rejects(decryptSecret(encryptionEnv, "smtp_password", sealed), /can't be decrypted/);
  await assert.rejects(
    decryptSecret({ SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString("base64") }, "relay_api_key", sealed),
    /can't be decrypted/,
  );
  await assert.rejects(encryptSecret({}, "smtp_password", "x"), /SETTINGS_ENCRYPTION_KEY/);
  assert.equal(await decryptSecret({}, "smtp_password", "legacy-plain"), "legacy-plain");
});

test("a plain-text secret saved earlier is encrypted in place when the relay loads", async (t) => {
  const { db, DB } = settingsDb(t);
  db.exec(`UPDATE global_settings SET send_method = 'smtp', relay_auth = 'api_key', relay_provider = 'resend',
    relay_api_key = 're_plainKEY' WHERE id = 1`);
  const { loadRelay } = await import("../src/worker/email/send.ts");
  const relay = await loadRelay({ DB, ...encryptionEnv });
  assert.equal(relay.config.apiKey, "re_plainKEY");
  const stored = db.prepare("SELECT relay_api_key FROM global_settings").get().relay_api_key;
  assert.match(stored, /^enc:v1:/);
  assert.equal((await loadRelay({ DB, ...encryptionEnv })).config.apiKey, "re_plainKEY");
});
