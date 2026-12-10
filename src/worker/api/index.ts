import { Hono, type Context } from "hono";
import { z } from "zod";
import { requireSameOrigin } from "./csrf.ts";
import { composeApi, copyAddresses } from "./compose.ts";
import { contactsApi } from "./contacts.ts";
import { blockedSendersApi } from "./blocked-senders.ts";
import { mailRulesApi } from "./mail-rules.ts";
import { listThreadNotes, threadNotesApi } from "./thread-notes.ts";
import { replyRecipientsApi } from "./reply-recipients.ts";
import { threadContactApi } from "./thread-contact.ts";
import { contactNamesFor, replyGreetingApi } from "./reply-greeting.ts";
import { parseReplyRecipients } from "../../shared/reply-recipients.ts";
import { universalSearchApi } from "./universal-search.ts";
import { sendingApi } from "./sending.ts";
import { MAX_RECIPIENTS_PER_MESSAGE } from "../../shared/email-limits.ts";
import { isBlockedSenderAction } from "../../shared/blocked-senders.ts";
import { MAX_SENDER_NAME_LENGTH, normalizeSenderName } from "../../shared/sender-name.ts";
import { MAX_RICH_TEXT_HTML_LENGTH, normalizeMessageBody } from "../../shared/rich-text.ts";
import {
  effectiveSignature,
  parseSignatureInput,
  SIGNATURE_MODES,
  type SignatureMode,
} from "../../shared/signature.ts";
import { enqueueDraftRun } from "../agent/runs";
import {
  AttachmentInputError,
  type OutboundAttachmentInput,
} from "../email/attachments";
import { ReplyIntentError, sendReplyAttempt } from "../email/reply";
import { inlineImagesFromForm } from "./inline-images.ts";
import {
  blockRecipient,
  CatchAllError,
  createInboxFromCatchAll,
  listBlockedRecipients,
  listCatchAllAddresses,
  setDomainCatchAll,
  unblockRecipient,
} from "../inbox/catch-all";
import { createInbox, InboxCreationError, type StoredMailbox } from "../inbox/create";
import {
  deleteInbox,
  InboxDeletionError,
  purgeInboxObjects,
} from "../inbox/delete";
import {
  ConversationDeletionError,
  deleteArchivedConversations,
  emptyArchive,
  purgeConversationObjects,
} from "../inbox/delete-conversations";
import { pushToSubscribedBrowsers, validatePushSubscription } from "../notifications/push";
import { BlockRuleError } from "../spam/blocklist";
import {
  blockThreadSender,
  blockThreadSenders,
  BlockThreadSenderError,
} from "../spam/block-thread-sender";
import {
  effectiveTemplate,
  normalizeNotificationAddress,
  sendTestEmailNotification,
  validateTemplate,
  type StoredNotificationTemplate,
} from "../notifications/email";
import {
  DEFAULT_NOTIFICATION_BODY,
  DEFAULT_NOTIFICATION_FROM_NAME,
  DEFAULT_NOTIFICATION_SUBJECT,
} from "../../shared/notification-template";
import type {
  Attachment,
  BrowserPushSubscription,
  Domain,
  DraftRun,
  GeneralSettings,
  Label,
  LabelInput,
  Mailbox,
  Message,
  MessageBounce,
  BouncedRecipient,
  PlaybookInput,
  ThreadLabel,
} from "../../shared/types";

export const api = new Hono<{ Bindings: Env }>();
api.use("*", requireSameOrigin);
api.route("/compose", composeApi);
api.route("/contacts", contactsApi);
api.route("/blocked-senders", blockedSendersApi);
api.route("/mail-rules", mailRulesApi);
api.route("/threads", threadNotesApi);
api.route("/threads", replyRecipientsApi);
api.route("/threads", threadContactApi);
api.route("/settings/reply-greeting", replyGreetingApi);
api.route("/search/all", universalSearchApi);
api.route("/settings/sending", sendingApi);

api.get("/settings/general", async (c) => {
  const [settings, subscriptions] = await Promise.all([
    c.env.DB.prepare(
      `SELECT browser_notifications_enabled, email_notifications_enabled, email_notification_address,
              email_notification_from_name, email_notification_from_mailbox_id,
              email_notification_subject, email_notification_body, auto_create_contacts,
              default_signature_html, browser_new_email, email_new_email, browser_replies, email_replies,
              reply_greeting_enabled, reply_greeting_template, blocked_sender_action,
              reassign_forwards
       FROM global_settings WHERE id = 1`,
    ).first<
      StoredNotificationTemplate & {
        browser_notifications_enabled: number;
        email_notifications_enabled: number;
        email_notification_address: string | null;
        email_notification_from_mailbox_id: number | null;
        auto_create_contacts: number;
        default_signature_html: string | null;
        browser_new_email: number;
        email_new_email: number;
        browser_replies: number;
        email_replies: number;
        reply_greeting_enabled: number;
        reply_greeting_template: string | null;
        blocked_sender_action: string | null;
        reassign_forwards: number;
      }
    >(),
    c.env.DB.prepare("SELECT COUNT(*) AS count FROM push_subscriptions")
      .first<{ count: number }>(),
  ]);
  const configured = Boolean(
    c.env.VAPID_PUBLIC_KEY && c.env.VAPID_PRIVATE_JWK && c.env.VAPID_SUBJECT,
  );
  const template = effectiveTemplate(settings);
  const result: GeneralSettings = {
    browser_notifications_enabled: Boolean(settings?.browser_notifications_enabled),
    browser_notifications_configured: configured,
    push_subscription_count: Number(subscriptions?.count ?? 0),
    vapid_public_key: configured ? c.env.VAPID_PUBLIC_KEY! : null,
    email_notifications_enabled: Boolean(settings?.email_notifications_enabled),
    email_notification_address: settings?.email_notification_address ?? null,
    email_notification_template: {
      from_name: template.fromName,
      from_mailbox_id: settings?.email_notification_from_mailbox_id ?? null,
      subject: template.subject,
      body: template.body,
    },
    auto_create_contacts: Boolean(settings?.auto_create_contacts ?? 1),
    default_signature_html: settings?.default_signature_html ?? null,
    browser_new_email: Boolean(settings?.browser_new_email ?? 1),
    email_new_email: Boolean(settings?.email_new_email ?? 1),
    browser_replies: Boolean(settings?.browser_replies ?? 1),
    email_replies: Boolean(settings?.email_replies ?? 1),
    reply_greeting_enabled: Boolean(settings?.reply_greeting_enabled),
    reply_greeting_template: settings?.reply_greeting_template ?? null,
    blocked_sender_action: isBlockedSenderAction(settings?.blocked_sender_action)
      ? settings.blocked_sender_action
      : "archive",
    reassign_forwards: Boolean(settings?.reassign_forwards ?? 1),
  };
  return c.json(result);
});

api.post("/settings/browser-notifications", async (c) => {
  if (!c.env.VAPID_PUBLIC_KEY || !c.env.VAPID_PRIVATE_JWK || !c.env.VAPID_SUBJECT) {
    return c.json({ error: "Browser notifications are not configured on this server" }, 503);
  }

  const subscription = await c.req.json<BrowserPushSubscription>();
  if (!validatePushSubscription(subscription)) {
    return c.json({ error: "The browser returned an invalid Push Subscription" }, 400);
  }

  const userAgent = c.req.header("User-Agent")?.slice(0, 512) ?? null;
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO push_subscriptions
         (endpoint, expiration_time, p256dh, auth, user_agent)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         expiration_time = excluded.expiration_time,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    ).bind(
      subscription.endpoint,
      subscription.expirationTime ?? null,
      subscription.keys.p256dh,
      subscription.keys.auth,
      userAgent,
    ),
    c.env.DB.prepare(
      `UPDATE global_settings
       SET browser_notifications_enabled = 1,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = 1`,
    ),
  ]);
  return c.json({ ok: true });
});

// Browsers keep their Push Subscription after the server forgets it (turning
// notifications off anywhere clears every subscription, and push services
// rotate endpoints). The app re-sends its subscription on load so a browser
// that still believes it is subscribed actually receives notifications.
api.post("/settings/browser-notifications/sync", async (c) => {
  if (!c.env.VAPID_PUBLIC_KEY || !c.env.VAPID_PRIVATE_JWK || !c.env.VAPID_SUBJECT) {
    return c.json({ registered: false });
  }
  const subscription = await c.req.json<BrowserPushSubscription>().catch(() => null);
  if (!validatePushSubscription(subscription)) {
    return c.json({ error: "The browser returned an invalid Push Subscription" }, 400);
  }
  const userAgent = c.req.header("User-Agent")?.slice(0, 512) ?? null;
  const result = await c.env.DB.prepare(
    `INSERT INTO push_subscriptions
       (endpoint, expiration_time, p256dh, auth, user_agent)
     SELECT ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM global_settings WHERE id = 1 AND browser_notifications_enabled = 1)
     ON CONFLICT(endpoint) DO UPDATE SET
       expiration_time = excluded.expiration_time,
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       user_agent = excluded.user_agent,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  )
    .bind(
      subscription.endpoint,
      subscription.expirationTime ?? null,
      subscription.keys.p256dh,
      subscription.keys.auth,
      userAgent,
    )
    .run();
  return c.json({ registered: (result.meta.changes ?? 0) > 0 });
});

api.post("/settings/browser-notifications/test", async (c) => {
  if (!c.env.VAPID_PUBLIC_KEY || !c.env.VAPID_PRIVATE_JWK || !c.env.VAPID_SUBJECT) {
    return c.json({ error: "Browser notifications are not configured on this server" }, 503);
  }
  // The browser running the test names its own endpoint so the answer can say
  // whether this device got it, not just whether any browser did.
  const body = await c.req.json<{ endpoint?: unknown }>().catch(() => null);
  const endpoint = typeof body?.endpoint === "string" ? body.endpoint : null;
  const { outcomes, ...result } = await pushToSubscribedBrowsers(c.env, {
    title: "Test notification",
    body: "Browser notifications from Mailroom + are working.",
    tag: "mailroom-test",
    data: { url: "/inbox" },
  });
  const own = endpoint ? outcomes.find((outcome) => outcome.endpoint === endpoint) : undefined;
  return c.json({
    ...result,
    this_device: endpoint === null ? "unknown" : (own?.result ?? "not-registered"),
    this_device_status: own?.status ?? null,
    this_device_reason: own?.reason ?? null,
  });
});

api.delete("/settings/browser-notifications", async (c) => {
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE global_settings
       SET browser_notifications_enabled = 0,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = 1`,
    ),
    c.env.DB.prepare("DELETE FROM push_subscriptions"),
  ]);
  return c.json({ ok: true });
});

const NOTIFICATION_TYPE_COLUMNS = {
  browser_new_email: "browser_new_email",
  email_new_email: "email_new_email",
  browser_replies: "browser_replies",
  email_replies: "email_replies",
} as const;

/** What Browser and Email Notifications carry: new email and replies. */
api.put("/settings/notification-types", async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  const entries = Object.entries(body ?? {});
  if (
    entries.length === 0 ||
    entries.some(([key, value]) => !(key in NOTIFICATION_TYPE_COLUMNS) || typeof value !== "boolean")
  ) {
    return c.json({ error: "Send notification types as true or false" }, 400);
  }
  await c.env.DB.prepare(
    `UPDATE global_settings
     SET ${entries.map(([key]) => `${NOTIFICATION_TYPE_COLUMNS[key as keyof typeof NOTIFICATION_TYPE_COLUMNS]} = ?`).join(", ")},
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = 1`,
  )
    .bind(...entries.map(([, value]) => (value ? 1 : 0)))
    .run();
  return c.json({ ok: true });
});

api.put("/settings/email-notifications", async (c) => {
  const body = await c.req.json<{ address?: unknown }>().catch(() => null);
  const address = normalizeNotificationAddress(body?.address);
  if (!address) return c.json({ error: "Enter a valid email address" }, 400);

  const isInbox = await c.env.DB.prepare("SELECT id FROM mailboxes WHERE address = ?")
    .bind(address)
    .first();
  if (isInbox) {
    return c.json({ error: "Notifications can't be sent to one of this workspace's inboxes" }, 400);
  }

  await c.env.DB.prepare(
    `UPDATE global_settings
     SET email_notifications_enabled = CASE
           WHEN email_notification_address IS NULL THEN 1
           ELSE email_notifications_enabled
         END,
         email_notification_address = ?,
         email_notification_origin = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = 1`,
  )
    .bind(address, new URL(c.req.url).origin)
    .run();
  return c.json({ ok: true });
});

api.put("/settings/email-notification-template", async (c) => {
  const body = await c.req.json<{
    from_name?: unknown;
    from_mailbox_id?: unknown;
    subject?: unknown;
    body?: unknown;
  }>().catch(() => null);
  const fromName = typeof body?.from_name === "string" ? body.from_name.trim() : body?.from_name;
  const error = validateTemplate({ fromName, subject: body?.subject, body: body?.body });
  if (error) return c.json({ error }, 400);

  const fromMailboxId = body?.from_mailbox_id ?? null;
  if (fromMailboxId !== null) {
    if (typeof fromMailboxId !== "number" || !Number.isSafeInteger(fromMailboxId)) {
      return c.json({ error: "Choose an inbox to send from" }, 400);
    }
    const mailbox = await c.env.DB.prepare("SELECT id FROM mailboxes WHERE id = ?")
      .bind(fromMailboxId)
      .first();
    if (!mailbox) return c.json({ error: "That inbox no longer exists" }, 400);
  }

  await c.env.DB.prepare(
    `UPDATE global_settings
     SET email_notification_from_name = ?,
         email_notification_from_mailbox_id = ?,
         email_notification_subject = ?,
         email_notification_body = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = 1`,
  )
    .bind(
      // Fields left at the default stay NULL so they follow future default changes.
      fromName === DEFAULT_NOTIFICATION_FROM_NAME ? null : fromName,
      fromMailboxId,
      body!.subject === DEFAULT_NOTIFICATION_SUBJECT ? null : body!.subject,
      body!.body === DEFAULT_NOTIFICATION_BODY ? null : body!.body,
    )
    .run();
  return c.json({ ok: true });
});

api.post("/settings/email-notifications/test", async (c) => {
  try {
    const result = await sendTestEmailNotification(c.env);
    if (result.status !== "sent") {
      return c.json({ error: "Turn on email notifications before sending a test" }, 400);
    }
    return c.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error("Test email notification failed", { error: message });
    return c.json({ error: `Couldn’t send the test: ${message}` }, 502);
  }
});

api.put("/settings/blocked-sender-action", async (c) => {
  const body = await c.req.json<{ action?: unknown }>().catch(() => null);
  if (!isBlockedSenderAction(body?.action)) {
    return c.json({ error: "action must be archive or permanent_delete" }, 400);
  }
  await c.env.DB.prepare(
    `UPDATE global_settings
     SET blocked_sender_action = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = 1`,
  )
    .bind(body.action)
    .run();
  return c.json({ ok: true, action: body.action });
});

api.put("/settings/contacts", async (c) => {
  const body = await c.req.json<{ auto_create?: unknown; reassign_forwards?: unknown }>().catch(() => null);
  const autoCreate = body?.auto_create;
  const reassignForwards = body?.reassign_forwards;
  if (
    (autoCreate === undefined && reassignForwards === undefined) ||
    (autoCreate !== undefined && typeof autoCreate !== "boolean") ||
    (reassignForwards !== undefined && typeof reassignForwards !== "boolean")
  ) {
    return c.json({ error: "auto_create and reassign_forwards must be true or false" }, 400);
  }
  // A setting left out keeps its value.
  await c.env.DB.prepare(
    `UPDATE global_settings
     SET auto_create_contacts = COALESCE(?, auto_create_contacts),
         reassign_forwards = COALESCE(?, reassign_forwards),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = 1`,
  )
    .bind(
      autoCreate === undefined ? null : autoCreate ? 1 : 0,
      reassignForwards === undefined ? null : reassignForwards ? 1 : 0,
    )
    .run();
  return c.json({ ok: true });
});

api.put("/settings/default-signature", async (c) => {
  const body = await c.req.json<{ html?: unknown }>().catch(() => null);
  const signature = parseSignatureInput(body?.html ?? null);
  if (!signature.ok) return c.json({ error: signature.error }, 400);
  await c.env.DB.prepare(
    `UPDATE global_settings
     SET default_signature_html = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = 1`,
  )
    .bind(signature.html)
    .run();
  return c.json({ ok: true, html: signature.html });
});

api.put("/settings/email-notifications/enabled", async (c) => {
  const body = await c.req.json<{ enabled?: unknown }>().catch(() => null);
  if (typeof body?.enabled !== "boolean") return c.json({ error: "enabled must be true or false" }, 400);

  const updated = await c.env.DB.prepare(
    `UPDATE global_settings
     SET email_notifications_enabled = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = 1 AND (? = 0 OR email_notification_address IS NOT NULL)
     RETURNING id`,
  )
    .bind(body.enabled ? 1 : 0, body.enabled ? 1 : 0)
    .first();
  if (!updated) return c.json({ error: "Add an email address before turning notifications on" }, 400);
  return c.json({ ok: true });
});

api.get("/mailboxes", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT m.*,
       (SELECT COUNT(*) FROM threads t
        WHERE t.mailbox_id = m.id AND t.is_read = 0 AND t.status != 'archived') AS unread_count,
       (SELECT default_signature_html FROM global_settings WHERE id = 1) AS default_signature_html,
       EXISTS (SELECT 1 FROM domains d WHERE d.catch_all_mailbox_id = m.id) AS is_catch_all
     FROM mailboxes m ORDER BY m.address`,
  ).all<
    Omit<Mailbox, "effective_signature_html" | "is_catch_all"> & {
      default_signature_html: string | null;
      is_catch_all: number;
    }
  >();
  return c.json(
    results.map(({ default_signature_html, ...mailbox }): Mailbox => ({
      ...mailbox,
      is_catch_all: Boolean(mailbox.is_catch_all),
      effective_signature_html: effectiveSignature(
        mailbox.signature_mode,
        mailbox.signature_html,
        default_signature_html,
      ),
    })),
  );
});

api.get("/domains", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT d.*,
       (SELECT COUNT(*) FROM mailboxes m WHERE m.domain_id = d.id) AS inbox_count
     FROM domains d
     ORDER BY d.name`,
  ).all<Omit<Domain, "catch_all_archive"> & { catch_all_archive: number }>();
  return c.json(results.map((domain) => ({ ...domain, catch_all_archive: Boolean(domain.catch_all_archive) })));
});

api.post("/domains", async (c) => {
  const body = await c.req.json<{ name?: string }>();
  const name = normalizeDomain(body.name ?? "");
  if (!isDomainName(name)) {
    return c.json({ error: "Enter a valid domain, such as example.com" }, 400);
  }

  const existing = await c.env.DB.prepare(
    `SELECT d.*,
       (SELECT COUNT(*) FROM mailboxes m WHERE m.domain_id = d.id) AS inbox_count
     FROM domains d WHERE d.name = ?`,
  )
    .bind(name)
    .first<Domain>();
  if (existing) return c.json(existing);

  const domain = await c.env.DB.prepare(
    `INSERT INTO domains (name) VALUES (?) RETURNING *`,
  )
    .bind(name)
    .first<Domain>();
  return c.json({ ...domain!, inbox_count: 0 }, 201);
});

api.post("/domains/:id/activate", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid domain" }, 400);

  const domain = await c.env.DB.prepare(
    `UPDATE domains
     SET status = 'active', activated_at = COALESCE(activated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     WHERE id = ? RETURNING *`,
  )
    .bind(id)
    .first<Domain>();
  if (!domain) return c.json({ error: "Domain not found" }, 404);
  return c.json({ ...domain, inbox_count: 0 });
});

api.post("/mailboxes", async (c) => {
  const body = await c.req.json<{ local_part?: string; domain_id?: number }>();
  try {
    const mailbox = await createInbox(c.env, {
      localPart: body.local_part ?? "",
      domainId: Number(body.domain_id),
    });
    return c.json(await newMailboxResponse(c.env, mailbox), 201);
  } catch (error) {
    if (error instanceof InboxCreationError) return c.json({ error: error.message }, error.status);
    throw error;
  }
});

async function newMailboxResponse(env: Env, mailbox: StoredMailbox): Promise<Mailbox> {
  const defaults = await env.DB.prepare(
    "SELECT default_signature_html FROM global_settings WHERE id = 1",
  ).first<{ default_signature_html: string | null }>();
  return {
    ...mailbox,
    unread_count: 0,
    is_catch_all: false,
    effective_signature_html: effectiveSignature(
      mailbox.signature_mode,
      mailbox.signature_html,
      defaults?.default_signature_html,
    ),
  };
}

api.put("/domains/:id/catch-all", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid domain" }, 400);
  const body = await c.req.json<{ mailbox_id?: unknown; archive?: unknown }>().catch(() => null);
  const mailboxId = body?.mailbox_id ?? null;
  if (mailboxId !== null && (typeof mailboxId !== "number" || !Number.isSafeInteger(mailboxId))) {
    return c.json({ error: "Choose an inbox, or turn the catch-all off" }, 400);
  }
  try {
    await setDomainCatchAll(c.env, id, mailboxId, body?.archive === true);
    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof CatchAllError) return c.json({ error: error.message }, error.status);
    throw error;
  }
});

api.get("/mailboxes/:id/catch-all/addresses", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid inbox" }, 400);
  return c.json(await listCatchAllAddresses(c.env, id));
});

api.post("/catch-all/inboxes", async (c) => {
  const body = await c.req.json<{ address?: unknown; move_conversations?: unknown }>().catch(() => null);
  try {
    const created = await createInboxFromCatchAll(c.env, {
      address: body?.address,
      moveConversations: body?.move_conversations === true,
    });
    return c.json(
      { mailbox: await newMailboxResponse(c.env, created.mailbox), moved: created.moved },
      201,
    );
  } catch (error) {
    if (error instanceof CatchAllError) return c.json({ error: error.message }, error.status);
    throw error;
  }
});

api.get("/blocked-recipients", async (c) => c.json(await listBlockedRecipients(c.env)));

api.post("/blocked-recipients", async (c) => {
  const body = await c.req.json<{ address?: unknown }>().catch(() => null);
  try {
    return c.json(await blockRecipient(c.env, body?.address), 201);
  } catch (error) {
    if (error instanceof CatchAllError) return c.json({ error: error.message }, error.status);
    throw error;
  }
});

api.delete("/blocked-recipients/:id", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid blocked address" }, 400);
  if (!(await unblockRecipient(c.env, id))) return c.json({ error: "Blocked address not found" }, 404);
  return c.json({ ok: true });
});

api.patch("/mailboxes/:id", async (c) => {
  const body = await c.req.json<{
    agent_mode?: "off" | "draft" | "auto";
    agent_instructions?: string;
    display_name?: unknown;
    signature_mode?: unknown;
    signature_html?: unknown;
  }>();
  const fields: string[] = [];
  const values: unknown[] = [];
  if (body.display_name !== undefined) {
    if (body.display_name !== null && typeof body.display_name !== "string") {
      return c.json({ error: "invalid display_name" }, 400);
    }
    const displayName = normalizeSenderName(body.display_name);
    if (displayName.length > MAX_SENDER_NAME_LENGTH) {
      return c.json({ error: `Keep the sender name under ${MAX_SENDER_NAME_LENGTH} characters` }, 400);
    }
    fields.push("display_name = ?");
    values.push(displayName || null);
  }
  if (body.signature_mode !== undefined) {
    if (!SIGNATURE_MODES.includes(body.signature_mode as SignatureMode)) {
      return c.json({ error: "invalid signature_mode" }, 400);
    }
    fields.push("signature_mode = ?");
    values.push(body.signature_mode);
  }
  if (body.signature_html !== undefined) {
    const signature = parseSignatureInput(body.signature_html);
    if (!signature.ok) return c.json({ error: signature.error }, 400);
    fields.push("signature_html = ?");
    values.push(signature.html);
  }
  if (body.agent_mode !== undefined) {
    if (!["off", "draft", "auto"].includes(body.agent_mode)) {
      return c.json({ error: "invalid agent_mode" }, 400);
    }
    fields.push("agent_mode = ?");
    values.push(body.agent_mode);
  }
  if (body.agent_instructions !== undefined) {
    fields.push("agent_instructions = ?");
    values.push(body.agent_instructions || null);
  }
  if (fields.length === 0) return c.json({ error: "no fields to update" }, 400);
  await c.env.DB.prepare(`UPDATE mailboxes SET ${fields.join(", ")} WHERE id = ?`)
    .bind(...values, c.req.param("id"))
    .run();
  return c.json({ ok: true });
});

api.delete("/mailboxes/:id", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid inbox" }, 400);

  const body = await c.req.json<{ confirm_address?: unknown }>().catch(() => null);
  if (!body || typeof body.confirm_address !== "string") {
    return c.json({ error: "Type the inbox address to confirm deletion" }, 400);
  }

  try {
    const deleted = await deleteInbox(c.env, {
      id,
      confirmAddress: body.confirm_address,
    });
    c.executionCtx.waitUntil(
      purgeInboxObjects(c.env.RAW, deleted.id, c.env.DB).catch((error) => {
        console.error("Inbox object cleanup failed", {
          inboxId: deleted.id,
          error,
        });
      }),
    );
    return c.json({
      ok: true,
      deleted_id: deleted.id,
      domain_id: deleted.domainId,
    });
  } catch (error) {
    if (error instanceof InboxDeletionError) {
      return c.json({ error: error.message }, error.status);
    }
    throw error;
  }
});

api.get("/playbooks", async (c) => {
  const mailboxId = Number(c.req.query("mailbox_id"));
  if (!Number.isInteger(mailboxId) || mailboxId <= 0) {
    return c.json({ error: "mailbox_id is required" }, 400);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM playbooks
     WHERE mailbox_id = ?
     ORDER BY enabled DESC, updated_at DESC, id DESC`,
  )
    .bind(mailboxId)
    .all();
  return c.json(results);
});

api.post("/playbooks", async (c) => {
  const body = await c.req.json<PlaybookInput>();
  const validation = validatePlaybook(body);
  if (validation) return c.json({ error: validation }, 400);

  const playbook = await c.env.DB.prepare(
    `INSERT INTO playbooks
       (mailbox_id, name, when_to_use, instructions, example_reply, enabled)
     VALUES (?, ?, ?, ?, ?, ?)
     RETURNING *`,
  )
    .bind(
      body.mailbox_id,
      body.name.trim(),
      body.when_to_use.trim(),
      body.instructions.trim(),
      body.example_reply?.trim() || null,
      body.enabled === false ? 0 : 1,
    )
    .first();
  return c.json(playbook, 201);
});

api.patch("/playbooks/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "invalid playbook id" }, 400);

  const body = await c.req.json<Partial<PlaybookInput>>();
  const fields: string[] = [];
  const values: unknown[] = [];
  const textFields = ["name", "when_to_use", "instructions", "example_reply"] as const;

  for (const field of textFields) {
    if (body[field] === undefined) continue;
    const value = body[field]?.trim() ?? "";
    if (field !== "example_reply" && !value) {
      return c.json({ error: `${field} cannot be empty` }, 400);
    }
    fields.push(`${field} = ?`);
    values.push(value || null);
  }
  if (body.enabled !== undefined) {
    fields.push("enabled = ?");
    values.push(body.enabled ? 1 : 0);
  }
  if (fields.length === 0) return c.json({ error: "no fields to update" }, 400);

  fields.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
  const playbook = await c.env.DB.prepare(
    `UPDATE playbooks SET ${fields.join(", ")} WHERE id = ? RETURNING *`,
  )
    .bind(...values, id)
    .first();
  if (!playbook) return c.json({ error: "playbook not found" }, 404);
  return c.json(playbook);
});

api.delete("/playbooks/:id", async (c) => {
  const result = await c.env.DB.prepare("DELETE FROM playbooks WHERE id = ?")
    .bind(c.req.param("id"))
    .run();
  if (!result.meta.changes) return c.json({ error: "playbook not found" }, 404);
  return c.json({ ok: true });
});

api.get("/labels", async (c) => {
  const mailboxId = Number(c.req.query("mailbox_id") ?? 0);
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM labels
     WHERE (? = 0 OR mailbox_id = ?)
     ORDER BY mailbox_id, name`,
  )
    .bind(mailboxId, mailboxId)
    .all<Label>();
  return c.json(results);
});

api.post("/labels", async (c) => {
  const body = await c.req.json<LabelInput>();
  const validation = validateLabel(body);
  if (validation) return c.json({ error: validation }, 400);

  const mailbox = await c.env.DB.prepare("SELECT id FROM mailboxes WHERE id = ?")
    .bind(body.mailbox_id)
    .first();
  if (!mailbox) return c.json({ error: "Inbox not found" }, 404);

  const count = await c.env.DB.prepare(
    "SELECT COUNT(*) AS count FROM labels WHERE mailbox_id = ?",
  )
    .bind(body.mailbox_id)
    .first<{ count: number }>();
  if (Number(count?.count ?? 0) >= MAX_LABELS_PER_MAILBOX) {
    return c.json(
      { error: `This inbox already has the maximum of ${MAX_LABELS_PER_MAILBOX} labels` },
      409,
    );
  }

  try {
    const label = await c.env.DB.prepare(
      `INSERT INTO labels (mailbox_id, name, condition)
       VALUES (?, ?, ?)
       RETURNING *`,
    )
      .bind(body.mailbox_id, body.name.trim(), body.condition.trim())
      .first<Label>();
    return c.json(label, 201);
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) {
      return c.json({ error: "A label with this name already exists" }, 409);
    }
    throw error;
  }
});

api.patch("/labels/:id", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "invalid label id" }, 400);

  const body = await c.req.json<Partial<LabelInput>>();
  const fields: string[] = [];
  const values: unknown[] = [];
  for (const field of ["name", "condition"] as const) {
    if (body[field] === undefined) continue;
    const value = body[field]?.trim() ?? "";
    if (!value) return c.json({ error: `${field} cannot be empty` }, 400);
    fields.push(`${field} = ?`);
    values.push(value);
  }
  if (fields.length === 0) return c.json({ error: "no fields to update" }, 400);

  fields.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
  try {
    const label = await c.env.DB.prepare(
      `UPDATE labels SET ${fields.join(", ")} WHERE id = ? RETURNING *`,
    )
      .bind(...values, id)
      .first<Label>();
    if (!label) return c.json({ error: "label not found" }, 404);
    return c.json(label);
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) {
      return c.json({ error: "A label with this name already exists" }, 409);
    }
    throw error;
  }
});

api.delete("/labels/:id", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "invalid label id" }, 400);
  const results = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM thread_labels WHERE label_id = ?").bind(id),
    c.env.DB.prepare("UPDATE mail_rules SET label_id = NULL WHERE label_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM labels WHERE id = ?").bind(id),
  ]);
  if (!results[2].meta.changes) return c.json({ error: "label not found" }, 404);
  return c.json({ ok: true });
});

api.get("/threads", async (c) => {
  const mailboxId = c.req.query("mailbox_id");
  const domain = c.req.query("domain")?.trim().toLowerCase() ?? "";
  const labelId = c.req.query("label_id");
  const status = c.req.query("status") ?? "open";
  if (!["open", "archived", "needs_human"].includes(status)) {
    return c.json({ error: "status must be open, archived or needs_human" }, 400);
  }
  const beforeAt = c.req.query("before_at") ?? "";
  const beforeId = parsePositiveId(c.req.query("before_id") ?? "") ?? 0;
  const conditions = [
    "t.status = ?2",
    "(?3 = 0 OR EXISTS (SELECT 1 FROM thread_labels tl WHERE tl.thread_id = t.id AND tl.label_id = ?3))",
    "(?4 = '' OR t.last_message_at < ?4 OR (t.last_message_at = ?4 AND t.id < ?5))",
    `(?6 = '' OR ${MAILBOX_DOMAIN_SQL} = ?6)`,
  ];
  if (mailboxId) conditions.push("t.mailbox_id = ?1");
  if (c.req.query("unread") === "1") conditions.push("t.is_read = 0");
  const { results } = await c.env.DB.prepare(
    `SELECT t.*, m.address AS mailbox_address, m.color AS mailbox_color,
       m.agent_mode AS mailbox_agent_mode,
       ${THREAD_CORRESPONDENT_COLUMNS},
       (SELECT COUNT(*) FROM drafts d
        WHERE d.thread_id = t.id AND d.status = 'pending'
          AND d.source_inbound_message_id = latest_inbound.id) AS pending_draft_count,
       latest_run.status AS draft_run_status,
       latest_run.error AS draft_run_error,
       COALESCE(latest_inbound.is_auto_submitted, 0) AS latest_inbound_is_auto_submitted,
       latest_message.direction AS last_message_direction
     FROM threads t
     JOIN mailboxes m ON m.id = t.mailbox_id
     LEFT JOIN messages latest_message ON latest_message.id = (
       SELECT lm.id FROM messages lm WHERE lm.thread_id = t.id
       ORDER BY lm.created_at DESC, lm.id DESC LIMIT 1
     )
     LEFT JOIN messages latest_inbound ON latest_inbound.id = (
       SELECT li.id FROM messages li
       WHERE li.thread_id = t.id AND li.direction = 'inbound'
       ORDER BY li.created_at DESC, li.id DESC LIMIT 1
     )
     LEFT JOIN draft_runs latest_run ON latest_run.id = (
       SELECT dr.id FROM draft_runs dr
       WHERE dr.inbound_message_id = latest_inbound.id
       ORDER BY dr.created_at DESC, dr.id DESC LIMIT 1
     )
     WHERE ${conditions.join(" AND ")}
     ORDER BY t.last_message_at DESC, t.id DESC LIMIT ${THREAD_PAGE_SIZE}`,
  )
    .bind(mailboxId ?? 0, status, labelId ?? 0, beforeAt, beforeId, domain)
    .all();
  const rows = results as unknown as Array<{ id: number; labels: ThreadLabel[] }>;
  await attachLabels(c.env, rows);
  return c.json(rows);
});

api.get("/threads/:id", async (c) => {
  const id = c.req.param("id");
  const thread = await c.env.DB.prepare(
    `SELECT t.*, m.address AS mailbox_address, m.color AS mailbox_color,
       m.agent_mode AS mailbox_agent_mode,
       ${THREAD_CORRESPONDENT_COLUMNS},
       (SELECT COUNT(*) FROM drafts d
        WHERE d.thread_id = t.id AND d.status = 'pending'
          AND d.source_inbound_message_id = latest_inbound.id) AS pending_draft_count,
       latest_run.status AS draft_run_status,
       latest_run.error AS draft_run_error,
       COALESCE(latest_inbound.is_auto_submitted, 0) AS latest_inbound_is_auto_submitted,
       latest_message.direction AS last_message_direction
     FROM threads t
     JOIN mailboxes m ON m.id = t.mailbox_id
     LEFT JOIN messages latest_message ON latest_message.id = (
       SELECT lm.id FROM messages lm WHERE lm.thread_id = t.id
       ORDER BY lm.created_at DESC, lm.id DESC LIMIT 1
     )
     LEFT JOIN messages latest_inbound ON latest_inbound.id = (
       SELECT li.id FROM messages li
       WHERE li.thread_id = t.id AND li.direction = 'inbound'
       ORDER BY li.created_at DESC, li.id DESC LIMIT 1
     )
     LEFT JOIN draft_runs latest_run ON latest_run.id = (
       SELECT dr.id FROM draft_runs dr
       WHERE dr.inbound_message_id = latest_inbound.id
       ORDER BY dr.created_at DESC, dr.id DESC LIMIT 1
     )
     WHERE t.id = ?`,
  )
    .bind(id)
    .first();
  if (!thread) return c.json({ error: "thread not found" }, 404);
  await attachLabels(c.env, [thread as { id: number; labels: ThreadLabel[] }]);

  const [messages, drafts, draftRun, notes] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at").bind(id).all(),
    c.env.DB.prepare(
      `SELECT d.*, p.name AS playbook_name
       FROM drafts d LEFT JOIN playbooks p ON p.id = d.playbook_id
       WHERE d.thread_id = ? AND d.status = 'pending'
         AND d.source_inbound_message_id = (
           SELECT id FROM messages
           WHERE thread_id = ? AND direction = 'inbound'
           ORDER BY created_at DESC, id DESC LIMIT 1
         )
       ORDER BY d.created_at`,
    )
      .bind(id, id)
      .all(),
    c.env.DB.prepare(
      `SELECT * FROM draft_runs
       WHERE inbound_message_id = (
         SELECT id FROM messages
         WHERE thread_id = ? AND direction = 'inbound'
         ORDER BY created_at DESC, id DESC LIMIT 1
       )
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
      .bind(id)
      .first<DraftRun>(),
    listThreadNotes(c.env.DB, Number(id)),
  ]);

  const messageRows = messages.results as unknown as Message[];
  const messageIds = messageRows.map((message) => message.id);
  let attachments: Attachment[] = [];
  if (messageIds.length > 0) {
    const placeholders = messageIds.map(() => "?").join(", ");
    const result = await c.env.DB.prepare(
      `SELECT id, message_id, filename, content_type, size, disposition, content_id
       FROM attachments WHERE message_id IN (${placeholders}) ORDER BY id`,
    )
      .bind(...messageIds)
      .all<Attachment>();
    attachments = result.results;
  }
  const bouncesByMessage = new Map<number, MessageBounce[]>();
  const outboundIds = messageRows.filter((message) => message.direction === "outbound").map((message) => message.id);
  if (outboundIds.length > 0) {
    const placeholders = outboundIds.map(() => "?").join(", ");
    const { results: bounces } = await c.env.DB.prepare(
      `SELECT message_id, recipient, status, diagnostic, created_at
       FROM message_bounces WHERE message_id IN (${placeholders}) ORDER BY id`,
    )
      .bind(...outboundIds)
      .all<MessageBounce>();
    for (const bounce of bounces) {
      const list = bouncesByMessage.get(bounce.message_id) ?? [];
      list.push(bounce);
      bouncesByMessage.set(bounce.message_id, list);
    }
  }
  const attachmentsByMessage = new Map<number, Attachment[]>();
  for (const attachment of attachments) {
    const list = attachmentsByMessage.get(attachment.message_id) ?? [];
    list.push(attachment);
    attachmentsByMessage.set(attachment.message_id, list);
  }
  const enrichedMessages = messageRows.map((message) => ({
    ...message,
    attachments: attachmentsByMessage.get(message.id) ?? [],
    bounces: bouncesByMessage.get(message.id) ?? [],
  }));
  const contactNames = await contactNamesFor(c.env.DB, [
    ...messageRows.flatMap((message) => [
      message.from_address,
      ...addressList(message.reply_to_addresses),
      ...addressList(message.to_addresses),
      ...addressList(message.cc_addresses),
    ]),
    ...(parseReplyRecipients((thread as { reply_recipients?: string | null }).reply_recipients ?? null).to ?? []),
  ]);
  return c.json({
    thread,
    messages: enrichedMessages,
    drafts: drafts.results,
    draft_run: draftRun ?? null,
    notes,
    contact_names: contactNames,
  });
});

// Every address that has bounced, with its latest reason, so recipient fields
// can warn before mail is sent to it again.
api.get("/bounced-recipients", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT recipient, status, diagnostic, created_at FROM (
       SELECT lower(recipient) AS recipient, status, diagnostic, created_at,
              row_number() OVER (PARTITION BY lower(recipient) ORDER BY created_at DESC, id DESC) AS n
       FROM message_bounces
     ) WHERE n = 1
     ORDER BY created_at DESC LIMIT 2000`,
  ).all<BouncedRecipient>();
  return c.json(results);
});

api.get("/attachments/:id", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid attachment" }, 400);
  const attachment = await c.env.DB.prepare(
    `SELECT filename, content_type, size, r2_key FROM attachments WHERE id = ?`,
  )
    .bind(id)
    .first<{ filename: string | null; content_type: string; size: number; r2_key: string }>();
  if (!attachment) return c.json({ error: "Attachment not found" }, 404);
  const object = await c.env.RAW.get(attachment.r2_key);
  if (!object) return c.json({ error: "Attachment file is unavailable" }, 404);

  const filename = attachment.filename || `attachment-${id}`;
  const headers = new Headers({
    "Content-Type": attachment.content_type || "application/octet-stream",
    "Content-Length": String(attachment.size),
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  return new Response(object.body, { headers });
});

api.post("/draft-runs/:id/retry", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid Draft Run" }, 400);
  const run = await c.env.DB.prepare(
    "SELECT id, thread_id, inbound_message_id, status FROM draft_runs WHERE id = ?",
  )
    .bind(id)
    .first<{ id: number; thread_id: number; inbound_message_id: number; status: string }>();
  if (!run) return c.json({ error: "Draft Run not found" }, 404);
  if (run.status === "superseded") {
    return c.json({ error: "A newer customer message has replaced this Draft Run" }, 409);
  }
  if (run.status === "ready") return c.json({ error: "This draft is already ready" }, 409);
  await enqueueDraftRun(c.env, run.thread_id, run.inbound_message_id);
  return c.json({ ok: true });
});

api.post("/threads/:id/draft", async (c) => {
  const threadId = parsePositiveId(c.req.param("id"));
  if (threadId === null) return c.json({ error: "Invalid conversation" }, 400);

  const thread = await c.env.DB.prepare(
    `SELECT t.id, m.agent_mode
     FROM threads t JOIN mailboxes m ON m.id = t.mailbox_id
     WHERE t.id = ?`,
  )
    .bind(threadId)
    .first<{ id: number; agent_mode: Mailbox["agent_mode"] }>();
  if (!thread) return c.json({ error: "Conversation not found" }, 404);
  if (thread.agent_mode === "off") {
    return c.json({ error: "Turn on AI drafting for this inbox first" }, 409);
  }

  const latestMessage = await c.env.DB.prepare(
    `SELECT id, direction, is_auto_submitted
     FROM messages WHERE thread_id = ?
     ORDER BY created_at DESC, id DESC LIMIT 1`,
  )
    .bind(threadId)
    .first<{ id: number; direction: "inbound" | "outbound"; is_auto_submitted: number }>();
  if (!latestMessage || latestMessage.direction !== "inbound") {
    return c.json({ error: "The latest message does not need an AI draft" }, 409);
  }
  if (latestMessage.is_auto_submitted) {
    return c.json({ error: "Automated messages are not drafted" }, 409);
  }

  const runId = await enqueueDraftRun(c.env, threadId, latestMessage.id);
  return c.json({ ok: true, run_id: runId }, 202);
});

api.post("/threads/bulk", async (c) => {
  const body = await c.req.json<{ ids?: unknown; action?: unknown }>();
  const ids = Array.isArray(body.ids)
    ? [...new Set(body.ids.filter((id) => Number.isInteger(id) && (id as number) > 0))]
    : [];
  if (ids.length === 0 || ids.length > 100) {
    return c.json({ error: "ids must contain 1-100 conversation ids" }, 400);
  }
  if (body.action === "delete") return removeArchivedConversations(c, ids as number[]);

  const updates: Record<string, string> = {
    read: "is_read = 1",
    archive: "status = 'archived'",
    unarchive: "status = CASE status WHEN 'archived' THEN 'open' ELSE status END",
  };
  const update = typeof body.action === "string" ? updates[body.action] : undefined;
  if (!update) {
    return c.json({ error: "action must be read, archive, unarchive or delete" }, 400);
  }

  const placeholders = ids.map(() => "?").join(", ");
  const result = await c.env.DB.prepare(
    `UPDATE threads SET ${update} WHERE id IN (${placeholders})`,
  )
    .bind(...ids)
    .run();
  return c.json({ ok: true, updated: Number(result.meta.changes ?? 0) });
});

api.post("/threads/bulk/block-sender", async (c) => {
  const body = await c.req.json<{ ids?: unknown; scope?: unknown }>().catch(() => null);
  const ids = Array.isArray(body?.ids)
    ? [...new Set(body.ids.filter((id) => Number.isInteger(id) && (id as number) > 0))]
    : [];
  if (ids.length === 0 || ids.length > 100) {
    return c.json({ error: "ids must contain 1-100 conversation ids" }, 400);
  }
  const scope = body?.scope;
  if (scope !== "inbox" && scope !== "all") {
    return c.json({ error: "scope must be inbox or all" }, 400);
  }
  return c.json(
    await blockThreadSenders(c.env, ids as number[], scope, { onObjectsFreed: purgeLater(c) }),
  );
});

api.post("/threads/:id/read", async (c) => {
  await c.env.DB.prepare("UPDATE threads SET is_read = 1 WHERE id = ?").bind(c.req.param("id")).run();
  return c.json({ ok: true });
});

api.post("/threads/:id/archive", async (c) => {
  await c.env.DB.prepare("UPDATE threads SET status = 'archived' WHERE id = ?")
    .bind(c.req.param("id"))
    .run();
  return c.json({ ok: true });
});

api.post("/threads/:id/unarchive", async (c) => {
  await c.env.DB.prepare("UPDATE threads SET status = 'open' WHERE id = ? AND status = 'archived'")
    .bind(c.req.param("id"))
    .run();
  return c.json({ ok: true });
});

api.post("/threads/:id/block-sender", async (c) => {
  const threadId = parsePositiveId(c.req.param("id"));
  if (threadId === null) return c.json({ error: "Invalid conversation" }, 400);
  const body = await c.req
    .json<{ kind?: unknown; scope?: unknown; address?: unknown }>()
    .catch(() => null);
  const kind = body?.kind;
  const scope = body?.scope;
  const address = body?.address;
  if (address !== undefined && (typeof address !== "string" || address.length > 320)) {
    return c.json({ error: "address must be an email address" }, 400);
  }
  if (kind !== "address" && kind !== "domain") {
    return c.json({ error: "kind must be address or domain" }, 400);
  }
  if (scope !== "inbox" && scope !== "all") {
    return c.json({ error: "scope must be inbox or all" }, 400);
  }
  try {
    return c.json(
      await blockThreadSender(c.env, threadId, kind, scope, address, {
        onObjectsFreed: purgeLater(c),
      }),
    );
  } catch (error) {
    if (error instanceof BlockThreadSenderError || error instanceof BlockRuleError) {
      return c.json({ error: error.message }, error.status);
    }
    throw error;
  }
});

api.post("/archive/empty", async (c) => {
  const deleted = await emptyArchive(c.env);
  c.executionCtx.waitUntil(
    purgeConversationObjects(c.env.RAW, deleted.objectKeys).catch((error) => {
      console.error("Archive object cleanup failed", { error });
    }),
  );
  return c.json({ ok: true, deleted: deleted.ids.length, skipped: deleted.skipped });
});

api.delete("/threads/:id", async (c) => {
  const threadId = parsePositiveId(c.req.param("id"));
  if (threadId === null) return c.json({ error: "Invalid conversation" }, 400);
  // A single Conversation is deleted from its own menu after confirmation,
  // so it does not need to be archived first.
  return removeArchivedConversations(c, [threadId], { includeOpen: true });
});

/** Purges R2 objects freed by deleted Conversations after the response. */
function purgeLater(c: Context<{ Bindings: Env }>) {
  return (keys: string[]) => {
    c.executionCtx.waitUntil(
      purgeConversationObjects(c.env.RAW, keys).catch((error) => {
        console.error("Blocked sender object cleanup failed", { error });
      }),
    );
  };
}

async function removeArchivedConversations(
  c: Context<{ Bindings: Env }>,
  ids: number[],
  options: { includeOpen?: boolean } = {},
) {
  try {
    const deleted = await deleteArchivedConversations(c.env, { ids, ...options });
    c.executionCtx.waitUntil(
      purgeConversationObjects(c.env.RAW, deleted.objectKeys).catch((error) => {
        console.error("Conversation object cleanup failed", {
          threadIds: deleted.ids,
          error,
        });
      }),
    );
    return c.json({ ok: true, deleted_ids: deleted.ids });
  } catch (error) {
    if (error instanceof ConversationDeletionError) {
      return c.json({ error: error.message }, error.status);
    }
    throw error;
  }
}

const replyCopies = z.object({
  to: z.array(z.email().max(254)).min(1).max(MAX_RECIPIENTS_PER_MESSAGE).optional(),
  cc: z.array(z.email().max(254)).max(MAX_RECIPIENTS_PER_MESSAGE),
  bcc: z.array(z.email().max(254)).max(MAX_RECIPIENTS_PER_MESSAGE),
});

api.post("/threads/:id/reply", async (c) => {
  const threadId = parsePositiveId(c.req.param("id"));
  if (threadId === null) return c.json({ error: "Invalid conversation" }, 400);

  let text = "";
  let html: string | undefined;
  let draftId: number | undefined;
  let attemptId = "";
  let to: unknown[] | undefined;
  let cc: unknown[] = [];
  let bcc: unknown[] = [];
  const attachments: OutboundAttachmentInput[] = [];
  if ((c.req.header("content-type") ?? "").includes("multipart/form-data")) {
    const form = await c.req.formData();
    const formText = form.get("text");
    const formHtml = form.get("html");
    const formDraft = form.get("draft_id");
    const formAttempt = form.get("attempt_id");
    text = typeof formText === "string" ? formText : "";
    html = typeof formHtml === "string" && formHtml ? formHtml : undefined;
    attemptId = typeof formAttempt === "string" ? formAttempt : "";
    // A form that chose its To recipients says so even when it removed them all.
    to = form.has("to_set") ? copyAddresses(form, "to") : undefined;
    cc = copyAddresses(form, "cc");
    bcc = copyAddresses(form, "bcc");
    if (formDraft !== null && formDraft !== "") {
      const parsed = Number(formDraft);
      draftId = Number.isInteger(parsed) ? parsed : Number.NaN;
    }
    for (const value of form.getAll("attachments")) {
      if (value instanceof File) {
        attachments.push({
          filename: value.name,
          contentType: value.type,
          disposition: "attachment",
          content: await value.arrayBuffer(),
        });
      }
    }
    const inlineImages = await inlineImagesFromForm(form, html);
    if ("error" in inlineImages) return c.json({ error: inlineImages.error }, 400);
    attachments.push(...inlineImages);
  } else {
    const body = await c.req.json<{
      text?: string;
      html?: string;
      draft_id?: number;
      attempt_id?: string;
      to?: unknown[];
      cc?: unknown[];
      bcc?: unknown[];
    }>();
    text = body.text ?? "";
    html = typeof body.html === "string" && body.html ? body.html : undefined;
    draftId = body.draft_id;
    attemptId = body.attempt_id ?? "";
    to = Array.isArray(body.to) ? body.to : undefined;
    cc = Array.isArray(body.cc) ? body.cc : [];
    bcc = Array.isArray(body.bcc) ? body.bcc : [];
  }

  if (html !== undefined && html.length > MAX_RICH_TEXT_HTML_LENGTH) {
    return c.json({ error: "This reply is too long" }, 400);
  }
  if (!normalizeMessageBody(text, html).text && attachments.length === 0) {
    return c.json({ error: "text is required" }, 400);
  }
  if (!attemptId || attemptId.length > 120 || !/^[a-zA-Z0-9_-]+$/.test(attemptId)) {
    return c.json({ error: "attempt_id is required" }, 400);
  }
  if (draftId !== undefined && (!Number.isInteger(draftId) || draftId <= 0)) {
    return c.json({ error: "invalid draft_id" }, 400);
  }
  const copies = replyCopies.safeParse({ to, cc, bcc });
  if (!copies.success) {
    const path = copies.error.issues[0]?.path[0];
    if (path === "to" && Array.isArray(to) && to.length === 0) {
      return c.json({ error: "Add at least one To recipient" }, 400);
    }
    const field = path === "bcc" ? "Bcc" : path === "to" ? "To" : "Cc";
    return c.json(
      { error: `Enter valid ${field} email addresses, up to ${MAX_RECIPIENTS_PER_MESSAGE} recipients` },
      400,
    );
  }

  try {
    const result = await sendReplyAttempt(c.env, {
      attemptId,
      threadId,
      text,
      html,
      to: copies.data.to,
      cc: copies.data.cc,
      bcc: copies.data.bcc,
      attachments,
      draftId,
    });
    if (result.status === "failed") return c.json(result, 502);
    if (result.status === "pending" || result.status === "sending") return c.json(result, 202);
    return c.json(result);
  } catch (error) {
    if (error instanceof AttachmentInputError) {
      return c.json({ error: error.message }, 400);
    }
    if (error instanceof ReplyIntentError) {
      if (error.status === 404) return c.json({ error: error.message }, 404);
      if (error.status === 409) return c.json({ error: error.message }, 409);
      if (error.status === 400) return c.json({ error: error.message }, 400);
    }
    throw error;
  }
});

api.post("/drafts/:id/discard", async (c) => {
  await c.env.DB.prepare("UPDATE drafts SET status = 'discarded' WHERE id = ?")
    .bind(c.req.param("id"))
    .run();
  return c.json({ ok: true });
});

api.get("/search", async (c) => {
  const q = c.req.query("q")?.trim();
  const mailboxId = c.req.query("mailbox_id");
  const domain = c.req.query("domain")?.trim().toLowerCase() ?? "";
  const labelId = c.req.query("label_id");
  if (!q) return c.json([]);
  const { results } = await c.env.DB.prepare(
    `SELECT DISTINCT t.*, m.address AS mailbox_address, m.color AS mailbox_color,
       m.agent_mode AS mailbox_agent_mode,
       ${THREAD_CORRESPONDENT_COLUMNS},
       (SELECT COUNT(*) FROM drafts d
        WHERE d.thread_id = t.id AND d.status = 'pending'
          AND d.source_inbound_message_id = latest_inbound.id) AS pending_draft_count,
       latest_run.status AS draft_run_status,
       latest_run.error AS draft_run_error,
       COALESCE(latest_inbound.is_auto_submitted, 0) AS latest_inbound_is_auto_submitted,
       latest_message.direction AS last_message_direction
     FROM messages_fts f
     JOIN messages msg ON msg.id = f.rowid
     JOIN threads t ON t.id = msg.thread_id
     JOIN mailboxes m ON m.id = t.mailbox_id
     LEFT JOIN messages latest_message ON latest_message.id = (
       SELECT lm.id FROM messages lm WHERE lm.thread_id = t.id
       ORDER BY lm.created_at DESC, lm.id DESC LIMIT 1
     )
     LEFT JOIN messages latest_inbound ON latest_inbound.id = (
       SELECT li.id FROM messages li
       WHERE li.thread_id = t.id AND li.direction = 'inbound'
       ORDER BY li.created_at DESC, li.id DESC LIMIT 1
     )
     LEFT JOIN draft_runs latest_run ON latest_run.id = (
       SELECT dr.id FROM draft_runs dr
       WHERE dr.inbound_message_id = latest_inbound.id
       ORDER BY dr.created_at DESC, dr.id DESC LIMIT 1
     )
     WHERE messages_fts MATCH ?1
       AND (?2 = 0 OR t.mailbox_id = ?2)
       AND (?3 = 0 OR EXISTS (
         SELECT 1 FROM thread_labels tl
         WHERE tl.thread_id = t.id AND tl.label_id = ?3
       ))
       AND (?4 = 0 OR t.is_read = 0)
       AND (?5 = '' OR ${MAILBOX_DOMAIN_SQL} = ?5)
     ORDER BY t.last_message_at DESC LIMIT 50`,
  )
    .bind(q, mailboxId ?? 0, labelId ?? 0, c.req.query("unread") === "1" ? 1 : 0, domain)
    .all();
  const rows = results as unknown as Array<{ id: number; labels: ThreadLabel[] }>;
  await attachLabels(c.env, rows);
  return c.json(rows);
});

const MAX_LABELS_PER_MAILBOX = 20;
const THREAD_PAGE_SIZE = 50;
// The lowercase domain of the Inbox joined as `m`, matching mailboxDomain().
const MAILBOX_DOMAIN_SQL = "lower(substr(m.address, instr(m.address, '@') + 1))";

// The first To address of a Conversation's latest message, when that message
// was sent from the Inbox. Used for Conversations with no inbound mail yet.
const LATEST_RECIPIENT_SQL = `CASE WHEN latest_message.direction = 'outbound'
  THEN json_extract(latest_message.to_addresses, '$[0]') END`;

// Who a Conversation is with, for the list: the latest sender, named by their
// Contact, else by the name on their mail, else the address; or, when the
// Inbox started it and nobody has written back, the person it was sent to,
// named by their Contact, else by the name on their own mail, else the address.
// Expects `latest_message` and `latest_inbound` joins.
const THREAD_CORRESPONDENT_COLUMNS = `COALESCE(
         (SELECT c.name FROM contact_addresses ca JOIN contacts c ON c.id = ca.contact_id
          WHERE ca.address = latest_inbound.from_address AND trim(COALESCE(c.name, '')) <> ''),
         NULLIF(trim(latest_inbound.from_name), ''),
         latest_inbound.from_address,
         (SELECT c.name FROM contact_addresses ca JOIN contacts c ON c.id = ca.contact_id
          WHERE ca.address = ${LATEST_RECIPIENT_SQL} AND trim(COALESCE(c.name, '')) <> ''),
         (SELECT trim(nm.from_name) FROM messages nm
          WHERE nm.direction = 'inbound' AND nm.from_address = ${LATEST_RECIPIENT_SQL} COLLATE NOCASE
            AND trim(COALESCE(nm.from_name, '')) <> ''
          ORDER BY nm.created_at DESC, nm.id DESC LIMIT 1),
         ${LATEST_RECIPIENT_SQL}
       ) AS last_from,
       COALESCE(latest_inbound.from_address, ${LATEST_RECIPIENT_SQL}) AS last_from_address,
       CASE WHEN latest_inbound.id IS NULL AND ${LATEST_RECIPIENT_SQL} IS NOT NULL
         THEN 1 ELSE 0 END AS last_from_is_recipient`;

async function attachLabels(
  env: Env,
  rows: Array<{ id: number; labels: ThreadLabel[] }>,
): Promise<void> {
  if (rows.length === 0) return;
  const placeholders = rows.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(
    `SELECT tl.thread_id, l.id, l.name
     FROM thread_labels tl
     JOIN labels l ON l.id = tl.label_id
     WHERE tl.thread_id IN (${placeholders})
     ORDER BY l.name`,
  )
    .bind(...rows.map((row) => row.id))
    .all<{ thread_id: number; id: number; name: string }>();
  const byThread = new Map<number, ThreadLabel[]>();
  for (const row of results) {
    const list = byThread.get(row.thread_id) ?? [];
    list.push({ id: row.id, name: row.name });
    byThread.set(row.thread_id, list);
  }
  for (const row of rows) row.labels = byThread.get(row.id) ?? [];
}

function validateLabel(body: LabelInput): string | null {
  if (!Number.isInteger(body.mailbox_id) || body.mailbox_id <= 0) {
    return "mailbox_id is required";
  }
  if (!body.name?.trim()) return "name is required";
  if (!body.condition?.trim()) return "condition is required";
  if (body.name.length > 80) return "name is too long";
  if (body.condition.length > 2000) return "condition is too long";
  return null;
}

function validatePlaybook(body: PlaybookInput): string | null {
  if (!Number.isInteger(body.mailbox_id) || body.mailbox_id <= 0) {
    return "mailbox_id is required";
  }
  if (!body.name?.trim()) return "name is required";
  if (!body.when_to_use?.trim()) return "when_to_use is required";
  if (!body.instructions?.trim()) return "instructions are required";
  if (body.name.length > 120) return "name is too long";
  if (body.when_to_use.length > 4000) return "when_to_use is too long";
  if (body.instructions.length > 12000) return "instructions are too long";
  if ((body.example_reply?.length ?? 0) > 12000) return "example_reply is too long";
  return null;
}

function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\.$/, "");
}

function isDomainName(name: string): boolean {
  if (name.length < 3 || name.length > 253 || !name.includes(".")) return false;
  return name.split(".").every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
  );
}

function parsePositiveId(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** A stored JSON address list; anything unreadable is an empty list. */
function addressList(raw: string | null | undefined): string[] {
  try {
    const values = JSON.parse(raw || "[]") as unknown;
    return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}
