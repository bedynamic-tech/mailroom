import assert from "node:assert/strict";
import test from "node:test";
import {
  buildNewEmailNotification,
  pushToSubscribedBrowsers,
  validatePushSubscription,
} from "../src/worker/notifications/push.ts";

test("builds a concise notification that opens the exact conversation", () => {
  assert.deepEqual(
    buildNewEmailNotification({
      threadId: 42,
      senderName: "  Alice   Customer  ",
      senderAddress: "alice@example.com",
      subject: "  Refund   request  ",
    }),
    {
      title: "New email from Alice Customer",
      body: "Refund request",
      tag: "conversation-42",
      data: { url: "/inbox/42" },
    },
  );
});

test("falls back safely when sender and subject are empty", () => {
  const payload = buildNewEmailNotification({
    threadId: 7,
    senderName: null,
    senderAddress: "",
    subject: "",
  });
  assert.equal(payload.title, "New email from Unknown sender");
  assert.equal(payload.body, "(no subject)");
});

test("names a reply in an existing conversation as a reply", () => {
  const payload = buildNewEmailNotification({
    threadId: 7,
    isReply: true,
    senderName: "Alice",
    senderAddress: "alice@example.com",
    subject: "Re: Refund",
  });
  assert.equal(payload.title, "Reply from Alice");
});

test("accepts only complete HTTPS Push Subscriptions", () => {
  const valid = {
    endpoint: "https://push.example.com/subscriptions/abc",
    expirationTime: null,
    keys: {
      p256dh: "B".repeat(87),
      auth: "a".repeat(22),
    },
  };
  assert.equal(validatePushSubscription(valid), true);
  assert.equal(validatePushSubscription({ ...valid, endpoint: "http://push.example.com/abc" }), false);
  assert.equal(validatePushSubscription({ ...valid, keys: { ...valid.keys, auth: "short" } }), false);
  assert.equal(validatePushSubscription({ ...valid, expirationTime: -1 }), false);
});

test("reports each browser's outcome, records it and forgets gone endpoints", async () => {
  const vapid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const privateJWK = JSON.stringify(await crypto.subtle.exportKey("jwk", vapid.privateKey));
  const keyFor = async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    return Buffer.from(raw).toString("base64url");
  };
  const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
  const rows = [
    { endpoint: "https://web.push.apple.com/ok", expiration_time: null, p256dh: await keyFor(), auth },
    { endpoint: "https://web.push.apple.com/gone", expiration_time: null, p256dh: await keyFor(), auth },
    { endpoint: "https://fcm.googleapis.com/bad", expiration_time: null, p256dh: await keyFor(), auth },
  ];
  const statements = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        args: [],
        bind(...args) {
          statement.args = args;
          return statement;
        },
        all: async () => ({ results: rows }),
        run: async () => {
          statements.push(statement);
          return { meta: { changes: 1 } };
        },
      };
      return statement;
    },
    batch: async (list) => {
      statements.push(...list);
      return [];
    },
  };
  const statusFor = { ok: 201, gone: 410, bad: 403 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    new Response(url.endsWith("bad") ? "BadJwtToken" : "", { status: statusFor[url.split("/").pop()] });
  try {
    const result = await pushToSubscribedBrowsers(
      { DB: db, VAPID_PUBLIC_KEY: "x", VAPID_PRIVATE_JWK: privateJWK, VAPID_SUBJECT: "mailto:a@example.com" },
      { title: "t", body: "b", tag: "x", data: { url: "/inbox" } },
    );
    assert.equal(result.delivered, 1);
    assert.equal(result.removed, 1);
    assert.equal(result.failures.length, 1);
    const byEndpoint = Object.fromEntries(result.outcomes.map((o) => [o.endpoint.split("/").pop(), o]));
    assert.equal(byEndpoint.ok.result, "delivered");
    assert.equal(byEndpoint.gone.result, "removed");
    assert.deepEqual([byEndpoint.bad.result, byEndpoint.bad.status, byEndpoint.bad.reason], ["failed", 403, "BadJwtToken"]);
    const recorded = statements.filter((s) => s.sql.includes("last_push_status")).map((s) => s.args);
    assert.deepEqual(
      recorded.sort((a, b) => a[0] - b[0]),
      [
        [201, null, "https://web.push.apple.com/ok"],
        [403, "BadJwtToken", "https://fcm.googleapis.com/bad"],
      ],
    );
    assert.ok(statements.some((s) => s.sql.startsWith("DELETE") && s.args[0].endsWith("gone")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
