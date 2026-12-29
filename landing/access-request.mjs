// The server's side of the access form: POST /api/access-requests (L5 to L7 of the public page).
// It answers before any organization is resolved: it opens no organization's database,
// stores nothing, and does not touch the activity cache. It keeps only the counts of the
// limits, in memory, under a keyed hash of each visitor's address.
import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { checkAccessRequest, ACCESS_BODY_LIMIT_BYTES } from "./assets/access-rules.mjs";
import { isDeliveringTransport, sendMail as mailerSendMail } from "../mailer.mjs";
import { isLoopbackHost } from "../boot-guards.mjs";

/** The limits of L7. */
export const ACCESS_LIMITS = Object.freeze({ perVisitorPerHour: 3, perServerPerDay: 20, visitorWindowMs: 60 * 60 * 1000 });

/** The header of the visitor's address on Render, written by Cloudflare. A visitor cannot choose it. */
export const CLIENT_ADDRESS_HEADER = "cf-connecting-ip";

const LANGUAGE_NAMES = { es: "Spanish", en: "English" };
const BODY_TIMEOUT_MS = 10000;

const log = (text) => console.log(`[target-server] ${text}`);

/** Only a safe name of an error goes to the log: its message can quote an address. */
export function errorName(error) {
  const name = typeof error?.code === "string" ? error.code : error?.name;
  return typeof name === "string" && /^\w{1,60}$/.test(name) ? name : "unknown_error";
}

/** The first 64 bits of an IPv6 address, written in full: every address of one /64 is one visitor. */
export function ipv6Prefix64(address) {
  let canonical;
  try {
    canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head, tail] = canonical.split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : 8 - start.length - end.length;
  return [...start, ...Array(zeros).fill("0"), ...end]
    .slice(0, 4)
    .map((group) => group.padStart(4, "0"))
    .join(":");
}

/**
 * Who sends a request, for counting: the address in CF-Connecting-IP when it is valid, else
 * the socket's address. An IPv4 address counts as itself, an IPv6 address by its /64.
 * X-Forwarded-For is never used: a visitor can write it.
 */
export function visitorOf(headers, socketAddress) {
  const header = typeof headers[CLIENT_ADDRESS_HEADER] === "string" ? headers[CLIENT_ADDRESS_HEADER].trim() : "";
  const raw = isIP(header) ? header : String(socketAddress ?? "").trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(raw);
  const address = mapped ? mapped[1] : raw;
  // An address with a zone (fe80::1%eth0) is not a visitor of the internet: it counts as unknown.
  if (address.includes("%")) return "unknown";
  const version = isIP(address);
  if (version === 4) return `v4:${address}`;
  if (version === 6) {
    const prefix = ipv6Prefix64(address);
    return prefix ? `v6:${prefix}` : "unknown";
  }
  return "unknown";
}

/**
 * Whether another site sent the request. A browser always says so in Origin or in
 * Sec-Fetch-Site and a page cannot change them. A request with neither is not from a page.
 */
export function isFromAnotherSite(headers, publicOrigin = null) {
  const fetchSite = headers["sec-fetch-site"];
  if (fetchSite === "cross-site" || fetchSite === "same-site") return true;
  // A browser that says the request is same-origin means the page is the site's own, whatever Host the proxy
  // gave the server (nginx's default proxy_pass rewrites it to the upstream address).
  if (fetchSite === "same-origin" || fetchSite === "none") return false;
  const origin = headers.origin;
  if (origin === undefined) return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return true;
  }
  // The public address of the server is its own site too, behind a proxy that rewrites Host.
  if (publicOrigin && url.origin === publicOrigin) return false;
  const host = String(headers.host ?? "").toLowerCase();
  // Behind Render the protocol the visitor used is in X-Forwarded-Proto: the same host without encryption is another site.
  const secure = String(headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https";
  return url.host.toLowerCase() !== host || (secure && url.protocol !== "https:");
}

/**
 * The body as text, or null when it is larger than `limit`. It stops reading there, whatever
 * Content-Length says, and an empty text stands for one that did not arrive in time.
 */
export function readBodyLimited(req, limit = ACCESS_BODY_LIMIT_BYTES) {
  return new Promise((resolve) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      resolve(null);
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      resolve(value);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        finish(null);
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf8"));
    const onError = () => finish("");
    const timer = setTimeout(() => finish(""), BODY_TIMEOUT_MS);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

/** The JSON object of a text, or null when it is broken or is not an object. */
export function parseObject(text) {
  try {
    const data = JSON.parse(text);
    return data !== null && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * The limit per visitor: 3 sent requests in any hour. The count is kept under a keyed hash of
 * the visitor (the key is born and dies with the process) and each entry ends with its hour.
 */
export function createVisitorLimit({ secret = randomBytes(32), perHour = ACCESS_LIMITS.perVisitorPerHour, windowMs = ACCESS_LIMITS.visitorWindowMs } = {}) {
  const sent = new Map();
  const keyOf = (visitor) => createHmac("sha256", secret).update(visitor).digest("base64url");

  function forgetOld(at) {
    for (const [key, times] of sent) {
      const recent = times.filter((time) => at - time < windowMs);
      if (recent.length) sent.set(key, recent);
      else sent.delete(key);
    }
  }

  return {
    /** Takes one request of the visitor's allowance before sending. Null when none is left. */
    take(visitor, at) {
      forgetOld(at);
      const key = keyOf(visitor);
      const times = sent.get(key) ?? [];
      if (times.length >= perHour) return null;
      sent.set(key, [...times, at]);
      return () => {
        const left = [...(sent.get(key) ?? [])];
        const index = left.indexOf(at);
        if (index >= 0) left.splice(index, 1);
        if (left.length) sent.set(key, left);
        else sent.delete(key);
      };
    },
    /** Forgets what has ended; the storage of the limit holds only what is still counted. */
    prune: forgetOld,
    /** The stored keys, for the tests: they are hashes, never addresses. */
    keys: () => [...sent.keys()],
  };
}

/** The limit of the whole server: 20 sent requests per UTC day. */
export function createDailyLimit({ perDay = ACCESS_LIMITS.perServerPerDay } = {}) {
  let day = null;
  let count = 0;
  return {
    take(at) {
      const today = new Date(at).toISOString().slice(0, 10);
      if (today !== day) {
        day = today;
        count = 0;
      }
      if (count >= perDay) return null;
      count += 1;
      const thisDay = today;
      return () => {
        if (day === thisDay && count > 0) count -= 1;
      };
    },
    count: () => count,
  };
}

/** The mail to us about one request. Its body lists every field, the language and the time. */
export function accessRequestMail(values, at) {
  const language = LANGUAGE_NAMES[values.language] ?? values.language;
  return {
    subject: `Target access request: ${values.business}`,
    text: [
      `Name: ${values.name}`,
      `Company or team: ${values.business}`,
      `Email: ${values.email}`,
      `Phone: ${values.phone || "(none)"}`,
      `Language: ${language}`,
      `Time: ${new Date(at).toISOString()}`,
      "",
      "What they want to build:",
      values.use,
      "",
    ].join("\n"),
  };
}

/**
 * The handler of POST /api/access-requests. Its checks run in this order: another site (403),
 * the body (413), the JSON object (400), the trap (200, nothing sent), the fields (400), the
 * recipient (503 when there is none), the limits (429), and the mail (200, or 503 when it fails).
 */
export function createAccessRequestHandler({
  send = mailerSendMail,
  clock = () => Date.now(),
  recipients = () => ({
    contact: String(process.env.CONTACT_TO_EMAIL ?? "").trim(),
    superuser: String(process.env.TARGET_SUPERUSER_EMAIL ?? "").trim(),
  }),
  // Whether a mail transport that really delivers is in place. On a public bind a file or no-op transport
  // would take the request and deliver nothing, so the answer is 503 then (see the server's instance below).
  canDeliver = () => true,
  // The public address of the server, as an origin: a page of that origin is the site's own.
  publicOrigin = () => null,
  limits = {},
  secret = randomBytes(32),
} = {}) {
  const visitors = createVisitorLimit({ secret, perHour: limits.perHour, windowMs: limits.windowMs });
  const daily = createDailyLimit({ perDay: limits.perDay });

  function answer(res, status, body) {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }

  // Takes one request of the day and of the visitor. Either both are taken or none is.
  function take(visitor, at) {
    const giveBackDay = daily.take(at);
    if (!giveBackDay) return { code: "daily_limit" };
    const giveBackVisitor = visitors.take(visitor, at);
    if (!giveBackVisitor) {
      giveBackDay();
      return { code: "visitor_limit" };
    }
    return { code: null, giveBack: () => { giveBackVisitor(); giveBackDay(); } };
  }

  async function handle(req, res) {
    try {
      if (isFromAnotherSite(req.headers, publicOrigin())) return answer(res, 403, { error: "forbidden" });
      const text = await readBodyLimited(req);
      if (text === null) return answer(res, 413, { error: "too_large" });
      const data = parseObject(text);
      if (!data) return answer(res, 400, { errors: { body: "invalid" } });

      const checked = checkAccessRequest(data);
      // A robot that fills the trap is told that all went well, and nothing is sent.
      if (checked.honeypot) return answer(res, 200, { ok: true });
      if (!checked.ok) return answer(res, 400, { errors: checked.errors });

      const { contact, superuser } = recipients();
      const to = contact || superuser;
      if (!to) {
        log("access request: not sent (no recipient configured)");
        return answer(res, 503, { code: "unavailable" });
      }
      if (!canDeliver()) {
        log("access request: not sent (no mail transport that delivers)");
        return answer(res, 503, { code: "unavailable" });
      }

      const at = clock();
      const taken = take(visitorOf(req.headers, req.socket?.remoteAddress), at);
      if (taken.code) return answer(res, 429, { code: taken.code });

      let sent = false;
      try {
        const mail = accessRequestMail(checked.value, at);
        await send({ to, subject: mail.subject, text: mail.text, replyTo: checked.value.email, quietRecipient: true });
        sent = true;
      } catch (error) {
        log(`access request: not sent (${errorName(error)})`);
        return answer(res, 503, { code: "unavailable" });
      } finally {
        // A request whose mail did not go out does not count.
        if (!sent) taken.giveBack();
      }
      log("access request: mail sent");
      return answer(res, 200, { ok: true });
    } catch {
      // The error itself is not logged: it could quote what the visitor wrote.
      log("access request: unexpected error");
      return answer(res, 503, { code: "unavailable" });
    }
  }

  // For the tests and the tidy-up: the stored keys (hashes) and the pruning of what has ended.
  handle.prune = (at) => visitors.prune(at);
  handle.storedKeys = () => visitors.keys();
  return handle;
}

// The handler of the server. Its clock can be set by the tests; the limits live as long as the process.
let clock = () => Date.now();
let current = null;
// On a loopback address (the tests, QA and a developer's machine) the file outbox is accepted; anywhere else the
// mail must really go out.
const handler = () =>
  (current ??= createAccessRequestHandler({
    clock: () => clock(),
    canDeliver: () => isDeliveringTransport() || isLoopbackHost(process.env.HOST ?? "127.0.0.1"),
    publicOrigin: () => {
      try {
        return new URL(process.env.TARGET_PUBLIC_URL ?? "").origin;
      } catch {
        return null;
      }
    },
  }));

/** Answers POST /api/access-requests for the server. */
export function handleAccessRequest(req, res) {
  return handler()(req, res);
}

/** For the tests: a clock of their own. */
export function setAccessRequestClockForTests(next) {
  clock = next ?? (() => Date.now());
}

/** For the tests: forget the counts, as a new process does. */
export function resetAccessRequestsForTests() {
  current = null;
}

/** For the tests: the hashes the server keeps for the visitors counted now. */
export function storedVisitorKeysForTests() {
  return current?.storedKeys() ?? [];
}

// Tidy the storage once a minute even when nobody writes: entries whose hour ended are forgotten.
setInterval(() => current?.prune(clock()), 60 * 1000).unref?.();
