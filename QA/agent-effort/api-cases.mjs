#!/usr/bin/env node
/**
 * Agent effort, workflow 3/3 (target-server): the API QA cases C1–C6 of the program "Agent effort". The server is
 * checked against the throwaway hub, which is linked to it through remote sync and report: what the server answers and
 * stores, what the hub is sent, and what the hub then holds. Each case checks both sides. The browser cases C7 and C8
 * are not in this script.
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 QA_HUB_URL=http://127.0.0.1:8993 \
 *   QA_HOME=/tmp/target-qa-8993 QA_HUB_CONFIG=/tmp/target-qa-8993/target/config.json \
 *   QA_ADMIN_PASSWORD=… QA_INGEST_TOKEN=… QA_SERVER_DB=/tmp/…/target-server.db \
 *   node QA/agent-effort/api-cases.mjs
 *
 * Environment. All of these are required (no defaults: a run without them refuses with exit 2). The two secrets are
 * read from the environment and never printed or written:
 *   QA_BASE_URL       the throwaway server, http://127.0.0.1:8990 (or localhost)
 *   QA_HUB_URL        the throwaway hub, http://127.0.0.1:8993 (or localhost)
 *   QA_HOME           the throwaway hub's home, under /tmp
 *   QA_HUB_CONFIG     the throwaway hub's config.json: must be $QA_HOME/target/config.json
 *   QA_ADMIN_PASSWORD the seeded QA admin's password of the throwaway server
 *   QA_INGEST_TOKEN   the throwaway server's ingest token (the hub reports to it)
 *   QA_SERVER_DB      the throwaway server's database file, under /tmp: the run purges its QA- rows from it.
 *                     Optional only with QA_KEEP_DATA=1.
 *   QA_KEEP_DATA      optional, 1: the run keeps its data and the hub's links for the browser cases C7 and C8
 *   QA_UPGRADE_PORT   optional, 8996 by default: the port of the copy of this code that C6 starts on an old database
 *   QA_HUB_REPO       optional: the hub's source tree (default ../target). Its main branch gives the old hub database of
 *                     C6, and its working tree the new code that opens it.
 *
 * Safety. It runs against the THROWAWAY stack only and refuses (exit 2) otherwise, before any request:
 *   - the server must be http://127.0.0.1:8990 (or localhost), the hub http://127.0.0.1:8993;
 *     any production host, any https, and ports 8893 and 8890 (the live hub and broker) are refused;
 *   - QA_HOME and the hub config must be under /tmp, and the config must be the one of QA_HOME;
 *   - the hub's admin token is read from that config file and never printed or written;
 *   - C6 starts one more server on loopback, from this repository, with a database made under /tmp, and stops it.
 *
 * What it does, every run:
 *   0. guards; a sign-in to the server as the QA admin; the hub's report and sync settings are read (the baseline, kept
 *      in the results); the hub is linked to the server: its report to /ingest, its remote sync with a sync client of
 *      this run (its token in the hub's .env, which is restored after the run), sync turned on. The hub's own heartbeat
 *      must list the step.add command and standalone steps.
 *   1. the cases run at the same time (the hub applies one command of a remote workflow per sync tick, 10 s by default):
 *        C1  remote create: the recovery effort and a standalone step's effort reach the hub, and the server's answer
 *            and storage show them
 *        C2  remote step: add with an effort, change it, clear it, set it again, and an edit that omits it keeps it;
 *            the hub and the server agree at each step
 *        C3  templates: create, edit, export, import, steps from a template onto a remote; the catalog a hub pulls
 *            (catalog-sync/v1, by a device-linked hub of this run) and the hub's import of it
 *        C4  read model: the hub's own workflow reports its efforts; a change of the recovery effort and of a standalone
 *            step's effort is followed; a null clears it; a hub that sends no effort reads null
 *        C5  validation: the refusals (400 with the reason, nothing stored): on the server (creates, step commands,
 *            templates) and on the hub (its workflow create and its steps)
 *        C6  upgrade: a database written by the code of main opens with this code, keeps its data and reads null efforts;
 *            the hub's own database written by the code of main opens with the hub's code (its workflow and step are
 *            kept, their efforts read null); and the running hub reads null for an effort-less workflow and step
 *   2. cleanup, unless QA_KEEP_DATA=1: the QA- remotes (the hub deletes its copies), the QA- workflows of the hub and the
 *      QA- templates of both sides; the linked devices of this run are revoked; the QA- rows of the database are purged
 *      (their clients, commands, events, resources, devices and the events of the hub workflows of this run); the hub is
 *      unlinked (its .env as it was, its sync setting as it was, its report switched off: the hub never returns the
 *      report's token, so the report cannot be put back exactly). Every count left must be 0.
 *
 * Restarts. The hub reads its TARGET_SYNC_* once per process: a hub that ran a link before keeps the old token until it
 * restarts. Restart the QA hub before a run; the script says so when the hub is not linked.
 *
 * Limits, said in the results too: the hub is the real throwaway hub (its commands, templates, reports and database);
 * the fixture is the report of a hub from before efforts (C4); the copies of this code (C6) are started by the script.
 * No Claude, Codex or GitHub Copilot account is read, and no agent run is started.
 *
 * Output: one line per case, `PASS C<n> <title>` or `FAIL C<n> <title>: <reason>`, a cleanup line, then
 * `QA SUMMARY planned=6 passed=<n> failed=<m>`. The details, every secret masked, go to api-results.json next to this
 * file. Exit code 0 only when failed=0 and the cleanup left nothing; 1 otherwise; 2 when it refuses to run.
 *
 * Plain Node >= 24, built-ins only. A full run took about 90 seconds on the QA stack.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(SCRIPT_DIR, "..", "..");
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");

// --- Guards: the throwaway stack, or nothing ----------------------------------------------

function refuse(message) {
	process.stderr.write(`api-cases.mjs: refusing to run: ${message}\n`);
	process.exit(2);
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
/** The live hub and broker, and the stack's own ports of the other QA runs: never used by this script. */
const LIVE_PORTS = new Set(["8893", "8890"]);
const STACK_PORTS = new Set(["8990", "8993", "8994"]);

function required(name) {
	const value = process.env[name];
	if (value === undefined || value.trim() === "") refuse(`${name} is not set: the throwaway stack's environment is required`);
	return value.trim();
}

function localOrigin(name, value, port) {
	const url = URL.canParse(value) ? new URL(value) : null;
	if (!url) refuse(`${name} is not a URL`);
	if (url.protocol !== "http:") refuse(`${name} must be the throwaway stack over http on 127.0.0.1 (got ${url.protocol}//${url.host})`);
	if (!LOCAL_HOSTS.has(url.hostname)) refuse(`${name} must be 127.0.0.1 or localhost (got ${url.hostname}): production is never used`);
	if (LIVE_PORTS.has(url.port)) refuse(`${name} uses port ${url.port}, the live hub or broker: never used by QA`);
	if (url.port !== port) refuse(`${name} must use port ${port} (got ${url.port || "80"})`);
	return url.origin;
}

if (Number(process.versions.node.split(".")[0]) < 24) refuse(`Node 24 or later is needed (this is ${process.version})`);

const SERVER = localOrigin("QA_BASE_URL", required("QA_BASE_URL"), "8990");
const HUB = localOrigin("QA_HUB_URL", required("QA_HUB_URL"), "8993");
const QA_HOME = path.resolve(required("QA_HOME"));
if (!QA_HOME.startsWith("/tmp/")) refuse(`QA_HOME must be under /tmp (got ${QA_HOME})`);
const HUB_HOME = path.join(QA_HOME, "target");
const HUB_CONFIG = path.resolve(required("QA_HUB_CONFIG"));
if (HUB_CONFIG !== path.join(HUB_HOME, "config.json")) refuse(`QA_HUB_CONFIG must be ${path.join(HUB_HOME, "config.json")}`);
if (!fs.existsSync(HUB_CONFIG)) refuse(`${HUB_CONFIG} does not exist (is the throwaway hub set up?)`);
if (fs.realpathSync(HUB_CONFIG) !== HUB_CONFIG) refuse(`${HUB_CONFIG} is a link to another place`);

const HUB_CONFIG_JSON = (() => {
	let config;
	try {
		config = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8"));
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
	if (typeof config.adminToken !== "string" || config.adminToken === "") refuse(`no adminToken in ${HUB_CONFIG}`);
	if (config.port !== undefined && String(config.port) !== new URL(HUB).port) refuse(`${HUB_CONFIG} is of a hub on port ${config.port}, not of ${HUB}`);
	return config;
})();

const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = required("QA_ADMIN_PASSWORD");
const INGEST_TOKEN = required("QA_INGEST_TOKEN");
const HUB_ADMIN_TOKEN = HUB_CONFIG_JSON.adminToken;

/** The server's database, for the purge of the QA- events (optional only with QA_KEEP_DATA=1). */
const KEEP_DATA = process.env.QA_KEEP_DATA === "1";
const SERVER_DB = (() => {
	const raw = process.env.QA_SERVER_DB;
	if (raw === undefined || raw.trim() === "") {
		if (!KEEP_DATA) refuse("QA_SERVER_DB is not set: the run purges its QA- events from the throwaway database (or set QA_KEEP_DATA=1)");
		return null;
	}
	const file = path.resolve(raw.trim());
	if (!file.startsWith("/tmp/")) refuse(`QA_SERVER_DB must be under /tmp (got ${file})`);
	if (!fs.existsSync(file) || !fs.statSync(file).isFile()) refuse(`QA_SERVER_DB does not exist: ${file}`);
	return file;
})();

const UPGRADE_PORT = (() => {
	const raw = (process.env.QA_UPGRADE_PORT ?? "8996").trim();
	if (!/^\d{4,5}$/.test(raw)) refuse(`QA_UPGRADE_PORT must be a port number (got ${raw})`);
	if (LIVE_PORTS.has(raw) || STACK_PORTS.has(raw)) refuse(`QA_UPGRADE_PORT ${raw} is a live or stack port: never used by QA`);
	return raw;
})();

// --- Constants ----------------------------------------------------------------------------

/** Unique to this run: every QA- name carries it. */
const RUN_ID = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
const qa = (name) => `QA-${name}-${RUN_ID}`;
const isQa = (name) => typeof name === "string" && name.startsWith("QA-");
/** The instance of the fixture reports (C4), so their events are the only ones this run purges by instance. */
const FIXTURE_INSTANCE = `QA-agent-effort-${RUN_ID}`;

const REQUEST_TIMEOUT_MS = 20_000;
/** One command of a remote is applied per sync tick (10 s by default, 5 s at least): a wait gives the hub a minute. */
const HUB_WAIT_MS = 60_000;
const LINK_WAIT_MS = 120_000;
const POLL_MS = 1_000;
const WORK_DIR = path.join(QA_HOME, "work", `agent-effort-${RUN_ID}`);
const HUB_ENV_FILE = path.join(HUB_HOME, ".env");
/** The hub's source tree (its main branch is the old code of C6, the working tree the new one). */
const HUB_REPO = path.resolve(process.env.QA_HUB_REPO?.trim() || path.join(REPO_DIR, "..", "target"));
/** The hub's .env before this run linked it: restored at the end. null = there was none. */
let HUB_ENV_BEFORE = null;
let HUB_ENV_WRITTEN = false;
const SYNC_URL = SERVER;
const INGEST_URL = `${SERVER}/ingest`;

/** The template of C3, with its standalone step's effort. */
const TEMPLATE_STEPS = (effort) => [
	{ description: "C3 agent step" },
	{ kind: "standalone", description: "C3 standalone step", standaloneRunner: "claude", standaloneModel: "haiku", standaloneEffort: effort },
	{ kind: "standalone", description: "C3 inherited step", standaloneEffort: null },
];

const CASES = [
	["C1", "remote create: the recovery effort and a standalone step's effort reach the hub, and the answer and storage show them"],
	["C2", "remote step: add with an effort, change it, clear it, set it again, and an edit that omits it keeps it: the hub shows the same each time"],
	["C3", "templates: standaloneEffort survives create, edit, export, import, steps from a template, and the template sent to the hub"],
	["C4", "read model: the hub's own workflow reports its recovery and standalone efforts, follows a change, and a hub that sends none reads null"],
	["C5", "validation: an unknown level, a level the agent does not have, any level for cursor, and an effort on a step that is not standalone are 400 and store nothing"],
	["C6", "upgrade: a database written by the code of main opens with this code, keeps its data, and reads null efforts"],
];

// --- Masking: everything written or printed goes through here -----------------------------

const secrets = new Set([ADMIN_PASSWORD, INGEST_TOKEN, HUB_ADMIN_TOKEN]);
const addSecret = (value) => {
	if (typeof value === "string" && value.length >= 8) secrets.add(value);
};
const SECRET_KEY = /secret|token|password|authorization|cookie|credential|setupurl/i;

function maskText(text) {
	let out = String(text);
	for (const value of secrets) out = out.split(value).join("***");
	return out
		.replace(/\bsync_[0-9a-f]{16,}/gi, "***")
		.replace(/\b(Bearer\s+)[\w.~+/=-]{6,}/gi, "$1***")
		.replace(/target_auth=[^;\s"]+/g, "target_auth=***")
		.replace(/Target-Device v1 [^\s"]+/g, "Target-Device v1 ***")
		.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, (email) => (email === ADMIN_EMAIL ? email : "***@***"));
}

function maskDeep(value, key = "") {
	if (typeof value === "string") return SECRET_KEY.test(key) && value !== "" ? "***" : maskText(value);
	if (Array.isArray(value)) return value.map((item) => maskDeep(item, key));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, k)]));
	return value;
}

const say = (line) => process.stdout.write(`${maskText(line).replace(/\s*\n\s*/g, " ").trim()}\n`);
const json = (value) => maskText(JSON.stringify(value ?? null)).slice(0, 600);

// --- Results ------------------------------------------------------------------------------

const results = {
	runId: RUN_ID,
	startedAt: new Date().toISOString(),
	finishedAt: null,
	server: SERVER,
	hub: HUB,
	summary: null,
	cases: CASES.map(([id, title]) => ({ id, title, ok: null, detail: "not run", checks: [] })),
	/** The hub's report and sync settings before the run, and the sync client this run linked the hub with. */
	link: { baseline: null, report: null, sync: null, hubClient: null },
	created: [],
	cleanup: null,
	notes: [
		"The hub is the real throwaway hub: its commands, its templates and its reports. The fixtures are only the reports of a hub from before efforts (C4).",
		"C6 starts a copy of this code on an old database, on a loopback port of its own, and stops it at the end.",
	],
};

function writeResults() {
	try {
		fs.writeFileSync(RESULTS_FILE, `${JSON.stringify(maskDeep(results), null, 2)}\n`);
	} catch (err) {
		process.stderr.write(`could not write ${RESULTS_FILE}: ${String(err)}\n`);
	}
}

// --- Small helpers ------------------------------------------------------------------------

class CaseFailure extends Error {}
/** A condition a case must meet: its message is the reason the case failed. */
function expect(condition, message) {
	if (!condition) throw new CaseFailure(message);
}
const iso = (offsetSeconds = 0) => new Date(Date.now() + offsetSeconds * 1000).toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs, intervalMs = POLL_MS) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) return null;
		await sleep(intervalMs);
	}
}

/** One JSON request. `cookie` is the server session; `bearer` a token (hub admin, ingest, sync client). */
async function request(origin, method, route, { body, cookie, bearer, headers: extra = {} } = {}) {
	const headers = { accept: "application/json", ...extra };
	if (body !== undefined) headers["content-type"] = "application/json";
	if (cookie) headers.cookie = cookie;
	if (bearer) headers.authorization = `Bearer ${bearer}`;
	let res;
	let text = "";
	try {
		res = await fetch(new URL(route, origin), {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		text = await res.text();
	} catch (err) {
		throw new Error(`${method} ${route} got no answer (${err?.cause?.code ?? err?.name ?? "error"})`);
	}
	let parsed = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = null;
	}
	return { status: res.status, json: parsed, setCookie: res.headers.getSetCookie() };
}

let session = null;
const server = (method, route, body) => request(SERVER, method, route, { cookie: session, body });
const hubCall = (method, route, body) => request(HUB, method, route, { bearer: HUB_ADMIN_TOKEN, body });

// --- Sign-in, the hub's links, and the hub's own answers ----------------------------------

async function signIn() {
	const res = await request(SERVER, "POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
	expect(res.status === 200, `sign in as ${ADMIN_EMAIL}: HTTP ${res.status}`);
	expect(!res.json?.selectOrg, "the server asked to pick an organisation (a single-org QA server was expected)");
	const pair = res.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
	expect(pair, "no target_auth session cookie in the sign-in answer");
	addSecret(pair.slice("target_auth=".length));
	session = pair;
}

function readEnvFile() {
	try {
		return fs.readFileSync(HUB_ENV_FILE, "utf8");
	} catch {
		return null;
	}
}

function envValue(text, key) {
	for (const line of (text ?? "").split(/\r?\n/)) {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
		if (m && m[1] === key) return m[2].replace(/^(['"])(.*)\1$/, "$2");
	}
	return null;
}

function withEnvValues(text, values) {
	const kept = (text ?? "").split(/\r?\n/).filter((line) => {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
		return line !== "" && !(m && m[1] in values);
	});
	return `${[...kept, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join("\n")}\n`;
}

/** The hub reports to the server's /ingest, with the QA ingest token. Its settings before are the baseline. */
async function linkReport() {
	const before = (await hubCall("GET", "/api/settings/report")).json?.settings ?? null;
	results.link.baseline = { report: before };
	const put = await hubCall("PUT", "/api/settings/report", { enabled: true, url: INGEST_URL, token: INGEST_TOKEN, intervalMs: 1000 });
	expect(put.status === 200 && put.json?.settings?.enabled === true, `the hub's report settings were not saved: HTTP ${put.status}`);
	results.link.report = { enabled: true, url: INGEST_URL };
}

/**
 * Links the hub's remote sync to the server: a sync client of this run, its token and the server's URL in the
 * hub's .env (which the hub reads on each tick), and sync turned on in the hub. A token already in that .env is
 * used again when the server still takes it. Then the hub's own heartbeat must list the step.add command.
 */
async function linkSync() {
	const env = readEnvFile();
	HUB_ENV_BEFORE = env;
	const previousUrl = envValue(env, "TARGET_SYNC_URL");
	const previousToken = envValue(env, "TARGET_SYNC_TOKEN");
	results.link.baseline.sync = { url: previousUrl ? "set" : null, hasToken: Boolean(previousToken) };
	results.link.baseline.syncSettings = (await hubCall("GET", "/api/settings/sync")).json?.settings ?? null;

	let token = null;
	let clientId = null;
	let reused = false;
	if (previousUrl?.replace(/\/+$/, "") === SYNC_URL && previousToken) {
		addSecret(previousToken);
		const heartbeat = await request(SERVER, "POST", "/api/sync/heartbeat", { body: { status: "idle" }, bearer: previousToken });
		if (heartbeat.status === 200) {
			token = previousToken;
			reused = true;
		}
	}
	if (!token) {
		const reg = await server("POST", "/api/sync/register", { name: qa("hub") });
		expect(reg.status === 201 && reg.json?.client_token && reg.json?.client_id, `register the sync client of this run: HTTP ${reg.status}`);
		token = reg.json.client_token;
		clientId = reg.json.client_id;
		addSecret(token);
		results.created.push({ what: "sync client (hub link)", name: qa("hub"), id: clientId });
		fs.writeFileSync(HUB_ENV_FILE, withEnvValues(env, { TARGET_SYNC_URL: SYNC_URL, TARGET_SYNC_TOKEN: token }), { mode: 0o600 });
		HUB_ENV_WRITTEN = true;
	}
	const sync = await hubCall("PUT", "/api/settings/sync", { enabled: true });
	expect(sync.status === 200, `the hub's remote sync was not turned on: HTTP ${sync.status}`);
	results.link.sync = { enabled: true, reusedToken: reused };

	const since = iso();
	const online = await waitFor(async () => {
		const res = await server("GET", "/api/sync/clients");
		return (res.json?.clients ?? []).find(
			(c) =>
				(clientId ? c.id === clientId : isQa(c.name)) &&
				(c.last_seen_at ?? "") > since &&
				(c.capabilities?.commands ?? []).includes("step.add") &&
				(c.capabilities?.step_kinds ?? []).includes("standalone"),
		);
	}, LINK_WAIT_MS);
	expect(online, `the hub is not listed as an online sync client that runs standalone steps within ${LINK_WAIT_MS / 1000}s. A running hub keeps the TARGET_SYNC_* it read first, so the QA stack may need a restart`);
	results.link.hubClient = { id: online.id, name: online.name, stepKinds: online.capabilities.step_kinds };
	return online;
}

/** The hub's own workflow, as its API answers it: `{ workflow, steps }`, or null when it is not there. */
async function hubWorkflow(localId) {
	const res = await hubCall("GET", `/api/workflows/${encodeURIComponent(localId)}`);
	return res.status === 200 ? res.json : null;
}

/** A hub workflow's steps, as the summary of a failed wait shows them: each one's description and effort. */
const hubSummary = (detail) =>
	detail
		? { recoveryEffort: detail.workflow?.recoveryEffort ?? null, steps: (detail.steps ?? []).map((s) => [s.description, s.standaloneEffort ?? "(no key)"]) }
		: null;

/** Waits until `pick` holds for the hub's workflow, and returns its detail; otherwise throws with what the hub said. */
async function expectHub(localId, pick, what) {
	let last = null;
	const found = await waitFor(async () => {
		last = await hubWorkflow(localId);
		return last && pick(last) ? last : null;
	}, HUB_WAIT_MS);
	expect(found, `${what}: the hub does not show it within ${HUB_WAIT_MS / 1000}s; it shows ${json(hubSummary(last))}`);
	return found;
}

const hubStepNamed = (detail, description) => (detail?.steps ?? []).find((s) => s.description === description) ?? null;

// --- The server's remote workflows --------------------------------------------------------

async function createRemote(name, body = {}) {
	const res = await server("POST", "/api/sync/remote-workflows", { client_id: LINK.client.id, name, ...body });
	expect(res.status === 201 && res.json?.remote_workflow?.id, `create the remote workflow ${name}: HTTP ${res.status} ${json(res.json)}`);
	results.created.push({ what: "remote workflow", name, id: res.json.remote_workflow.id });
	return res.json;
}

async function remoteDetail(remoteId) {
	const res = await server("GET", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}`);
	return res.status === 200 ? res.json : null;
}

/** The commands of a remote as the hub last answered them, for a failed wait. */
const remoteCommands = (detail) => (detail?.recent_commands ?? []).map((c) => [c.type, c.status, c.error ?? null]);

/** The hub's local id of a remote, once the hub has acked its workflow.create. */
async function waitLocalId(remoteId, what) {
	let last = null;
	const found = await waitFor(async () => {
		last = await remoteDetail(remoteId);
		return last?.remote_workflow?.local_id ? last : null;
	}, HUB_WAIT_MS);
	expect(found, `${what}: the hub did not ack the workflow.create with a local id within ${HUB_WAIT_MS / 1000}s; its commands: ${json(remoteCommands(last))}`);
	HUB_IDS.add(found.remote_workflow.local_id);
	return found.remote_workflow.local_id;
}

/** Queues a command on a remote and returns the command as the server answers it. */
async function enqueue(remoteId, type, payload) {
	return server("POST", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}/commands`, { type, payload });
}

/** Waits until the server's copy of a remote's step has the effort `expected` (null included). */
async function expectRemoteEffort(remoteId, stepKey, expected, what) {
	let last = null;
	const found = await waitFor(async () => {
		last = await remoteDetail(remoteId);
		const step = last?.steps?.find((s) => s.step_key === stepKey);
		return step && step.standalone_effort === expected ? step : null;
	}, HUB_WAIT_MS);
	expect(found, `${what}: the server does not show ${expected} for ${stepKey} (it shows ${json(last?.steps?.find((s) => s.step_key === stepKey))})`);
}

// --- A device-linked hub (the catalog pull of C3) -----------------------------------------

/** Links a hub stand-in as a device of the QA admin, through the device-link contract (docs/device-linking-v1.md). */
async function linkDevice(name) {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const requested = await request(SERVER, "POST", "/api/device-links/requests", {
		body: {
			contract_version: "device-link/v1",
			device_name: name,
			hub_version: "0.0.0-qa",
			// A JWK's `x` is the raw 32-byte public key in base64url, as the contract asks.
			public_key: { algorithm: "ed25519", value: publicKey.export({ format: "jwk" }).x },
			requested_scopes: ["ingest:write", "sync:write"],
		},
	});
	expect(requested.status === 201 && requested.json?.polling_credential && requested.json?.request_id, `request the device link ${name}: HTTP ${requested.status} ${json(requested.json)}`);
	const pollingCredential = requested.json.polling_credential;
	addSecret(pollingCredential);
	const path = `/api/device-links/requests/${encodeURIComponent(requested.json.request_id)}`;
	const asHub = { headers: { authorization: `Target-Link ${pollingCredential}` } };
	const poll = await request(SERVER, "POST", `${path}/poll`, { body: {}, ...asHub });
	expect(poll.status === 200 && poll.json?.state === "pending", `the hub polls a pending link: HTTP ${poll.status} ${json(poll.json)}`);
	const approved = await request(SERVER, "POST", `${path}/approve`, { body: {}, cookie: session });
	expect(approved.status === 200 && approved.json?.state === "approved", `the QA admin approves the link: HTTP ${approved.status} ${json(approved.json)}`);
	const consumed = await request(SERVER, "POST", `${path}/consume`, { body: {}, ...asHub });
	expect(consumed.status === 201 && consumed.json?.device?.id && consumed.json?.device_secret, `the hub consumes the link: HTTP ${consumed.status} ${json(consumed.json)}`);
	addSecret(consumed.json.device_secret);
	const device = { name, id: consumed.json.device.id, secret: consumed.json.device_secret, privateKey, requestId: requested.json.request_id };
	DEVICES.push(device);
	results.created.push({ what: "linked device (hub stand-in)", name, id: device.id });
	return device;
}

/** The v1 device credential and its Ed25519 proof over the exact request (the body is the exact text sent). */
function deviceHeaders(device, method, route, bodyText) {
	const date = new Date().toISOString();
	const nonce = randomBytes(16).toString("base64url");
	const bodyHash = createHash("sha256").update(bodyText).digest("hex");
	const canonical = ["target-device-v1", method, route, bodyHash, date, nonce, device.id].join("\n");
	return {
		authorization: `Target-Device v1 ${device.id}.${device.secret}`,
		"x-target-date": date,
		"x-target-nonce": nonce,
		"x-target-signature": sign(null, Buffer.from(canonical), device.privateKey).toString("base64url"),
	};
}

// --- The hub link, once, before the cases -------------------------------------------------

const LINK = { client: null, error: null };
/** The hub's workflow ids this run made (its own C4 workflow, and the local ids of the remotes): their events are purged. */
const HUB_IDS = new Set();
/** The devices this run linked (a hub stand-in for the catalog pull of C3): revoked and purged by the cleanup. */
const DEVICES = [];

// --- The cases ----------------------------------------------------------------------------

/** C1: a remote create with a recovery effort and a standalone effort; the hub holds both. */
async function caseC1(rec) {
	const name = qa("c1");
	const description = `${name} standalone step`;
	const created = await createRemote(name, {
		agent: "claude",
		recovery_effort: "high",
		steps: [{ kind: "standalone", description, standalone_runner: "claude", standalone_model: "haiku", standalone_effort: "xhigh" }],
	});
	const remote = created.remote_workflow;
	expect(remote.recovery_effort === "high", `the answer of the create: recovery_effort is ${json(remote.recovery_effort)}, not "high"`);
	expect(created.command?.payload?.recovery_effort === "high", `the workflow.create sent to the hub: recovery_effort is ${json(created.command?.payload?.recovery_effort)}`);
	expect(created.step_commands?.[0]?.payload?.standalone_effort === "xhigh", `the step.add sent to the hub: standalone_effort is ${json(created.step_commands?.[0]?.payload?.standalone_effort)}`);
	rec.checks.push("the answer and the queued commands carry both efforts");

	const stored = await remoteDetail(remote.id);
	expect(stored?.remote_workflow?.recovery_effort === "high", "the stored workflow does not hold recovery_effort \"high\"");
	expect(stored?.steps?.[0]?.standalone_effort === "xhigh", `the stored step does not hold standalone_effort "xhigh" (it holds ${json(stored?.steps?.[0]?.standalone_effort)})`);
	rec.checks.push("the storage holds both efforts");

	const localId = await waitLocalId(remote.id, "C1");
	const hub = await expectHub(
		localId,
		(d) => d.workflow?.recoveryEffort === "high" && hubStepNamed(d, description)?.standaloneEffort === "xhigh",
		"C1 the hub's workflow",
	);
	const step = hubStepNamed(hub, description);
	expect(step?.standaloneRunner === "claude", `the hub's step runs ${json(step?.standaloneRunner)}, not claude`);
	rec.checks.push("the hub holds recovery_effort high and the step's effort xhigh");
	return `the hub's workflow ${localId} holds recovery effort high and the standalone step xhigh`;
}

/** C2: one remote step through add, change, clear, set again, and an edit that omits the effort. */
async function caseC2(rec) {
	const name = qa("c2");
	const created = await createRemote(name, { agent: "claude" });
	const remoteId = created.remote_workflow.id;
	const localId = await waitLocalId(remoteId, "C2");
	const stepKey = "c2-step";
	const description = `${name} standalone step`;
	const renamed = `${name} standalone step, renamed`;

	// 1. add with an effort
	let res = await enqueue(remoteId, "step.add", { step_key: stepKey, kind: "standalone", description, standalone_runner: "claude", standalone_effort: "high" });
	expect(res.status === 201, `step.add with an effort: HTTP ${res.status} ${json(res.json)}`);
	expect(res.json?.command?.payload?.standalone_effort === "high", `step.add sent: standalone_effort is ${json(res.json?.command?.payload?.standalone_effort)}`);
	await expectHub(localId, (d) => hubStepNamed(d, description)?.standaloneEffort === "high", "C2 add with high");
	await expectRemoteEffort(remoteId, stepKey, "high", "C2 add with high");
	rec.checks.push("add: the command, the hub and the server hold high");

	// 2. change it
	res = await enqueue(remoteId, "step.edit", { step_key: stepKey, standalone_effort: "low" });
	expect(res.status === 201 && res.json?.command?.payload?.standalone_effort === "low", `step.edit to low: HTTP ${res.status} ${json(res.json)}`);
	await expectHub(localId, (d) => hubStepNamed(d, description)?.standaloneEffort === "low", "C2 change to low");
	await expectRemoteEffort(remoteId, stepKey, "low", "C2 change to low");
	rec.checks.push("change: the hub and the server hold low");

	// 3. clear it with null
	res = await enqueue(remoteId, "step.edit", { step_key: stepKey, standalone_effort: null });
	expect(res.status === 201 && res.json?.command?.payload?.standalone_effort === null, `step.edit to null: HTTP ${res.status} ${json(res.json)}`);
	await expectHub(localId, (d) => hubStepNamed(d, description)?.standaloneEffort === null, "C2 clear with null");
	await expectRemoteEffort(remoteId, stepKey, null, "C2 clear with null");
	rec.checks.push("clear: the hub and the server hold null (inherited)");

	// 4. set it again
	res = await enqueue(remoteId, "step.edit", { step_key: stepKey, standalone_effort: "max" });
	expect(res.status === 201 && res.json?.command?.payload?.standalone_effort === "max", `step.edit to max: HTTP ${res.status} ${json(res.json)}`);
	await expectHub(localId, (d) => hubStepNamed(d, description)?.standaloneEffort === "max", "C2 set max");
	await expectRemoteEffort(remoteId, stepKey, "max", "C2 set max");
	rec.checks.push("set again: the hub and the server hold max");

	// 5. an edit that omits the effort keeps the stored one (the description changes)
	res = await enqueue(remoteId, "step.edit", { step_key: stepKey, description: renamed });
	expect(res.status === 201, `step.edit of the description only: HTTP ${res.status} ${json(res.json)}`);
	expect(!("standalone_effort" in (res.json?.command?.payload ?? {})), `the command sent to the hub carries a standalone_effort it was not given: ${json(res.json?.command?.payload)}`);
	await expectHub(localId, (d) => hubStepNamed(d, renamed)?.standaloneEffort === "max", "C2 omitted keeps max");
	await expectRemoteEffort(remoteId, stepKey, "max", "C2 omitted keeps max");
	rec.checks.push("an edit that omits the effort: the hub and the server still hold max");
	return "add, change, clear, set again and an omitting edit: the hub and the server agree at each step";
}

/** C3: a template's standalone effort through create, edit, export, import, the steps of a remote, and the hub. */
async function caseC3(rec) {
	const created = await server("POST", "/api/templates", { name: qa("c3-tpl"), steps: TEMPLATE_STEPS("high") });
	expect(created.status === 201, `create the template: HTTP ${created.status} ${json(created.json)}`);
	const template = created.json.template;
	results.created.push({ what: "template", name: qa("c3-tpl"), id: template.id });
	expect(template.steps?.[1]?.standaloneEffort === "high", `create: standaloneEffort is ${json(template.steps?.[1]?.standaloneEffort)}, not "high"`);
	expect(template.steps?.[2]?.standaloneEffort === null, `create: the inherited step's standaloneEffort is ${json(template.steps?.[2]?.standaloneEffort)}, not null`);
	const read = await server("GET", `/api/templates/${encodeURIComponent(template.id)}`);
	expect(read.json?.template?.steps?.[1]?.standaloneEffort === "high", "read: the stored template does not hold \"high\"");
	rec.checks.push("create and read keep high and the inherited null");

	const edited = await server("PATCH", `/api/templates/${encodeURIComponent(template.id)}`, { steps: TEMPLATE_STEPS("max") });
	expect(edited.status === 200 && edited.json?.template?.steps?.[1]?.standaloneEffort === "max", `edit: standaloneEffort is not "max" (HTTP ${edited.status})`);
	rec.checks.push("edit changes it to max");

	const exported = await server("GET", `/api/templates/${encodeURIComponent(template.id)}/export`);
	expect(exported.status === 200 && exported.json?.templates?.[0]?.steps?.[1]?.standaloneEffort === "max", `export: the bundle does not carry max (HTTP ${exported.status})`);
	const entry = exported.json.templates[0];
	rec.checks.push("export carries max");

	const imported = await server("POST", "/api/templates/import", { ...exported.json, templates: [{ ...entry, name: qa("c3-copy") }] });
	expect(imported.status === 201 && imported.json?.templates?.[0]?.steps?.[1]?.standaloneEffort === "max", `import: the copy does not hold max (HTTP ${imported.status} ${json(imported.json)})`);
	rec.checks.push("import keeps max");

	// The hub's own import of the same bundle: a hub holds the template as it was exported.
	const hubImport = await hubCall("POST", "/api/templates/import", { ...exported.json, templates: [{ ...entry, name: qa("c3-hub-import") }] });
	expect(hubImport.status === 200 || hubImport.status === 201, `the hub's import of the bundle: HTTP ${hubImport.status} ${json(hubImport.json)}`);
	const hubTemplate = await waitFor(async () => {
		const list = (await hubCall("GET", "/api/templates")).json?.templates ?? [];
		const found = list.find((t) => t.name === qa("c3-hub-import"));
		if (!found) return null;
		const detail = (await hubCall("GET", `/api/templates/${encodeURIComponent(found.id)}`)).json?.template;
		return detail?.steps?.[1]?.standaloneEffort === "max" ? detail : null;
	}, HUB_WAIT_MS);
	expect(hubTemplate, "the hub's import of the bundle does not hold a standalone step with max");
	rec.checks.push("the hub's own import holds max");

	// Steps from the template onto a remote workflow: each step.add carries its effort.
	const remote = await createRemote(qa("c3-apply"), { agent: "claude" });
	const remoteId = remote.remote_workflow.id;
	const localId = await waitLocalId(remoteId, "C3 steps from a template");
	const applied = await server("POST", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}/steps/from-template`, { template_id: template.id });
	expect(applied.status === 201, `steps from the template: HTTP ${applied.status} ${json(applied.json)}`);
	const sent = applied.json.commands.map((c) => c.payload);
	expect(!("standalone_effort" in sent[0]), "the agent step's step.add carries a standalone_effort");
	expect(sent[1].standalone_effort === "max", `the standalone step's step.add: standalone_effort is ${json(sent[1].standalone_effort)}, not "max"`);
	expect(sent[2].standalone_effort === null, `the inherited step's step.add: standalone_effort is ${json(sent[2].standalone_effort)}, not null`);
	rec.checks.push("steps from the template: the step.add commands carry max and null");
	await expectHub(localId, (d) => hubStepNamed(d, "C3 standalone step")?.standaloneEffort === "max" && hubStepNamed(d, "C3 inherited step")?.standaloneEffort === null, "C3 steps from the template");
	const remoteSteps = (await remoteDetail(remoteId))?.steps ?? [];
	expect(remoteSteps.find((s) => s.description === "C3 standalone step")?.standalone_effort === "max", "the server's steps do not hold max after the template");
	rec.checks.push("the hub holds the template's steps with max and null");

	// The catalog a hub pulls (catalog-sync/v1): a hub linked to this server as a device of the QA admin pulls it, and
	// the hub imports what it pulled. (A hub holds templates by this pull only: it does not take them as resources.)
	const device = await linkDevice(qa("c3-device"));
	const registration = { name: device.name, version: "0.0.0-qa", capabilities: { step_kinds: ["task", "command", "standalone"], resources: { version: 2, templates: true } } };
	const registered = await request(SERVER, "POST", "/api/sync/register", {
		body: registration,
		headers: deviceHeaders(device, "POST", "/api/sync/register", JSON.stringify(registration)),
	});
	expect(registered.status === 201 && registered.json?.client_id === device.id, `register the linked hub as a device: HTTP ${registered.status} ${json(registered.json)}`);
	const catalog = await request(SERVER, "GET", "/api/sync/catalog", { headers: deviceHeaders(device, "GET", "/api/sync/catalog", "") });
	expect(catalog.status === 200 && catalog.json?.contract_version === "catalog-sync/v1", `the catalog a linked hub pulls: HTTP ${catalog.status} ${json(catalog.json)}`);
	const pulled = (catalog.json.templates ?? []).find((t) => t.id === template.id);
	expect(pulled, "the catalog does not carry the template");
	expect(pulled.data?.steps?.[1]?.standaloneEffort === "max", `the catalog's standalone step: standaloneEffort is ${json(pulled.data?.steps?.[1]?.standaloneEffort)}, not "max"`);
	expect(pulled.data?.steps?.[2]?.standaloneEffort === null, "the catalog's inherited step does not hold null");
	rec.checks.push("the catalog a linked hub pulls carries max and null");
	const pulledImport = await hubCall("POST", "/api/templates/import", {
		kind: "target.templates",
		schemaVersion: 2,
		templates: [{ name: qa("c3-catalog"), tags: pulled.data.tags ?? [], steps: pulled.data.steps }],
	});
	expect(pulledImport.status === 200 || pulledImport.status === 201, `the hub's import of the pulled catalog: HTTP ${pulledImport.status} ${json(pulledImport.json)}`);
	const hubCatalog = await waitFor(async () => {
		const list = (await hubCall("GET", "/api/templates")).json?.templates ?? [];
		const found = list.find((t) => t.name === qa("c3-catalog"));
		if (!found) return null;
		const detail = (await hubCall("GET", `/api/templates/${encodeURIComponent(found.id)}`)).json?.template;
		return detail?.steps?.[1]?.standaloneEffort === "max" && detail?.steps?.[2]?.standaloneEffort === null ? detail : null;
	}, HUB_WAIT_MS);
	expect(hubCatalog, "the hub's copy of the pulled catalog does not hold max and null");
	rec.checks.push("the hub holds the pulled catalog's template with max and null");
	return "create, edit, export, import, the hub's import, steps from a template and the template sent to the hub all keep max";
}

/** C4: the hub's own workflow reports its efforts; changes are followed; a hub that sends none reads null. */
async function caseC4(rec) {
	fs.mkdirSync(WORK_DIR, { recursive: true });
	const name = qa("c4");
	const description = `${name} standalone step`;
	const created = await hubCall("POST", "/api/workflows", {
		name,
		runner: "claude",
		workdir: WORK_DIR,
		sandbox: "host",
		recoveryEffort: "high",
	});
	expect(created.status === 200 || created.status === 201, `create the hub's workflow: HTTP ${created.status} ${json(created.json)}`);
	const localId = created.json?.workflow?.id;
	expect(localId, "create the hub's workflow: no workflow in the answer");
	HUB_IDS.add(localId);
	results.created.push({ what: "hub workflow", name, id: localId });
	rec.checks.push(`the hub created its workflow ${localId} with recovery effort high`);

	const step = await hubCall("POST", `/api/workflows/${encodeURIComponent(localId)}/steps`, {
		description,
		kind: "standalone",
		standaloneRunner: "claude",
		standaloneModel: "haiku",
		standaloneEffort: "max",
	});
	expect(step.status === 200 || step.status === 201, `add the hub's standalone step: HTTP ${step.status} ${json(step.json)}`);

	// The server's detail of the workflow, read from what the hub reports.
	const seen = await waitFor(async () => {
		const res = await server("GET", `/api/workflows/${encodeURIComponent(localId)}`);
		const detail = res.status === 200 ? res.json : null;
		const found = detail?.steps?.find((s) => s.description === description);
		return detail?.workflow?.recoveryEffort === "high" && found?.standaloneEffort === "max" ? detail : null;
	}, HUB_WAIT_MS);
	expect(seen, "the server's workflow detail does not show recovery effort high and the standalone step's max, as the hub reports them");
	rec.checks.push("the detail shows recovery effort high and the standalone step's max");

	// A change on the hub is followed by the server.
	const changed = await hubCall("PATCH", `/api/workflows/${encodeURIComponent(localId)}/recovery-effort`, { recoveryEffort: "xhigh" });
	expect(changed.status === 200, `the hub's recovery-effort change: HTTP ${changed.status} ${json(changed.json)}`);
	const followed = await waitFor(async () => {
		const res = await server("GET", `/api/workflows/${encodeURIComponent(localId)}`);
		return res.status === 200 && res.json?.workflow?.recoveryEffort === "xhigh" ? res.json : null;
	}, HUB_WAIT_MS);
	expect(followed, "the server does not follow the hub's change of recovery effort to xhigh within a minute");
	rec.checks.push("a change of the recovery effort to xhigh is followed");

	// Null on the hub reads as the CLI default on the server.
	const cleared = await hubCall("PATCH", `/api/workflows/${encodeURIComponent(localId)}/recovery-effort`, { recoveryEffort: null });
	expect(cleared.status === 200, `the hub clears the recovery effort: HTTP ${cleared.status} ${json(cleared.json)}`);
	const reset = await waitFor(async () => {
		const res = await server("GET", `/api/workflows/${encodeURIComponent(localId)}`);
		return res.status === 200 && res.json?.workflow?.recoveryEffort === null ? res.json : null;
	}, HUB_WAIT_MS);
	expect(reset, "the server does not show null after the hub cleared the recovery effort");
	rec.checks.push("a null on the hub reads as null (the CLI default) on the server");

	// A standalone step's effort, changed through the server, is reported by the hub: the workflow detail follows it.
	const stepLabel = qa("c4-step");
	const linked = await createRemote(qa("c4-remote"), {
		agent: "claude",
		steps: [{ kind: "standalone", description: stepLabel, standalone_runner: "claude", standalone_effort: "low" }],
	});
	const linkedId = linked.remote_workflow.id;
	const linkedLocal = await waitLocalId(linkedId, "C4 standalone change");
	const linkedStepKey = linked.step_commands[0].payload.step_key;
	await expectHub(linkedLocal, (d) => hubStepNamed(d, stepLabel)?.standaloneEffort === "low", "C4 the hub's standalone step low");
	const detailShows = (level) =>
		waitFor(async () => {
			const res = await server("GET", `/api/workflows/${encodeURIComponent(linkedLocal)}`);
			const found = res.json?.steps?.find((st) => st.description === stepLabel);
			return res.status === 200 && found && found.standaloneEffort === level ? res.json : null;
		}, HUB_WAIT_MS);
	expect(await detailShows("low"), "the workflow detail does not show the standalone step's low, as the hub reports it");
	const changedStep = await enqueue(linkedId, "step.edit", { step_key: linkedStepKey, standalone_effort: "max" });
	expect(changedStep.status === 201, `change the standalone step's effort to max: HTTP ${changedStep.status} ${json(changedStep.json)}`);
	await expectHub(linkedLocal, (d) => hubStepNamed(d, stepLabel)?.standaloneEffort === "max", "C4 the hub's standalone step max");
	expect(await detailShows("max"), "the workflow detail does not follow the change of the standalone step to max");
	rec.checks.push("the workflow detail shows the standalone step's effort the hub reports, and follows a change of it");

	// A hub from before efforts sends none of the fields: the server reads null, not a guess.
	const oldName = qa("c4-old");
	const oldStep = `${oldName} standalone step`;
	const ingested = await request(SERVER, "POST", "/ingest", {
		bearer: INGEST_TOKEN,
		body: {
			instance_id: FIXTURE_INSTANCE,
			version: "0.0.0-qa",
			user: { display_name: "QA" },
			events: [
				{ id: `${RUN_ID}-old-created`, kind: "workflow.created", workflow_id: oldName, created_at: iso(-60), data: { name: oldName, agent_name: "claude" } },
				{
					id: `${RUN_ID}-old-plan`,
					kind: "workflow.plan",
					workflow_id: oldName,
					created_at: iso(-50),
					data: {
						name: oldName,
						status: "draft",
						steps: [{ step_id: "old-1", kind: "standalone", order_index: 0, description: oldStep, status: "pending", standalone_runner: "claude", standalone_model: "haiku" }],
					},
				},
			],
		},
	});
	expect(ingested.status === 200 && (ingested.json?.rejected ?? []).length === 0, `the fixture report was not accepted: HTTP ${ingested.status}`);
	results.created.push({ what: "fixture workflow (a hub before efforts)", name: oldName, id: oldName });
	const old = await waitFor(async () => {
		const res = await server("GET", `/api/workflows/${encodeURIComponent(oldName)}`);
		const found = res.json?.steps?.find((s) => s.description === oldStep);
		return res.status === 200 && res.json?.workflow?.recoveryEffort === null && found && found.standaloneEffort === null ? res.json : null;
	}, 60_000);
	expect(old, "a hub that sends no effort does not read as null on the server (recovery effort and the step's standalone effort)");
	rec.checks.push("a hub that sends no effort reads null for both");
	return "the hub's own workflow: recovery effort and the standalone step's effort shown, changes followed, a hub without efforts reads null";
}

/** C5: refusals. Each one is a 400 with the reason, and nothing is stored. */
async function caseC5(rec) {
	// The cases run at the same time, so only the names of this case are counted.
	const runPrefix = qa("c5");
	const countNamed = (list) => (list ?? []).filter((x) => String(x.name ?? "").startsWith(runPrefix)).length;
	const remotesNamed = async () => countNamed((await server("GET", "/api/sync/remote-workflows")).json?.remote_workflows);
	const templatesNamed = async () => countNamed((await server("GET", "/api/templates?limit=500")).json?.templates);
	expect((await remotesNamed()) === 0 && (await templatesNamed()) === 0, "this run's C5 names are already in use");

	const refusals = [
		["an unknown level", { name: `${runPrefix}-unknown`, agent: "claude", steps: [{ kind: "standalone", description: "x", standalone_runner: "claude", standalone_effort: "turbo" }] }, /unknown effort level "turbo"/],
		["a level the agent does not have", { name: `${runPrefix}-minimal`, agent: "claude", steps: [{ kind: "standalone", description: "x", standalone_runner: "claude", standalone_effort: "minimal" }] }, /effort level "minimal" is not a level of claude/],
		["any level for cursor", { name: `${runPrefix}-cursor`, agent: "cursor", steps: [{ kind: "standalone", description: "x", standalone_runner: "cursor", standalone_effort: "high" }] }, /cursor takes no effort level/],
		["an effort on an agent step", { name: `${runPrefix}-agent`, agent: "claude", steps: [{ description: "x", standalone_effort: "high" }] }, /only a standalone step has this setting/],
		["a recovery level the agent does not have", { name: `${runPrefix}-recovery`, agent: "claude", recovery_effort: "minimal" }, /effort level "minimal" is not a level of claude/],
	];
	const refused = [];
	for (const [label, body, pattern] of refusals) {
		const res = await server("POST", "/api/sync/remote-workflows", { client_id: LINK.client.id, ...body });
		const err = res.json?.errors?.[0];
		expect(res.status === 400, `${label}: HTTP ${res.status}, not 400 (${json(res.json)})`);
		expect(err && err.code === "effort" && pattern.test(err.message ?? ""), `${label}: the message does not say why: ${json(err)}`);
		refused.push(label);
	}
	expect((await remotesNamed()) === 0, "a refused create stored a remote workflow of this case");
	rec.checks.push(`the create refuses ${refused.length} cases with 400 and stores none`);

	// A step of a remote that already exists: refused by the enqueue, nothing queued.
	const holder = await createRemote(qa("c5-holder"), { agent: "claude" });
	const holderId = holder.remote_workflow.id;
	const agentStep = await enqueue(holderId, "step.add", { step_key: "c5-agent", description: "C5 agent step" });
	expect(agentStep.status === 201, `the plain agent step of the holder: HTTP ${agentStep.status} ${json(agentStep.json)}`);
	const before = await remoteDetail(holderId);
	const queuedBefore = (before?.pending_commands ?? []).length;
	const stepsBefore = (before?.steps ?? []).length;
	const queued = [
		["step.add with cursor and a level", { step_key: "c5-cursor", kind: "standalone", description: "x", standalone_runner: "cursor", standalone_effort: "high" }, /cursor takes no effort level/],
		["step.add with an effort and no standalone kind", { step_key: "c5-task", description: "x", standalone_effort: "high" }, /only a standalone step has this setting/],
		["step.edit of a stored agent step with an effort", { step_key: "c5-agent", standalone_effort: "high" }, /only a standalone step has this setting/],
		["step.add with an effort on a command step", { step_key: "c5-command", kind: "command", pipeline_id: "QA-no-such-pipeline", description: "x", standalone_effort: "high" }, /only a standalone step has this setting/],
	];
	for (const [label, payload, pattern] of queued) {
		const res = await enqueue(holderId, label.startsWith("step.edit") ? "step.edit" : "step.add", payload);
		const err = res.json?.errors?.[0];
		expect(res.status === 400, `${label}: HTTP ${res.status}, not 400 (${json(res.json)})`);
		expect(err && err.code === "effort" && pattern.test(err.message ?? ""), `${label}: the message does not say why: ${json(err)}`);
	}
	const after = await remoteDetail(holderId);
	expect((after?.pending_commands ?? []).length === queuedBefore && (after?.steps ?? []).length === stepsBefore, "a refused command was queued or stored a step");
	rec.checks.push(`the step commands refuse ${queued.length} cases with 400 and queue nothing`);

	// Templates: a command step, an agent step, a level the agent lacks, and cursor.
	const templatesCases = [
		["an effort on a command step", { name: `${runPrefix}-command`, steps: [{ kind: "command", pipelineId: "QA-no-such-pipeline", description: "x", standaloneEffort: "high" }] }, /only a standalone step has this setting/],
		["an effort on an agent step of a template", { name: `${runPrefix}-tpl-agent`, steps: [{ description: "x", standaloneEffort: "high" }] }, /only a standalone step has this setting/],
		["a level the template's agent lacks", { name: `${runPrefix}-tpl-minimal`, steps: [{ kind: "standalone", description: "x", standaloneRunner: "claude", standaloneEffort: "minimal" }] }, /effort level "minimal" is not a level of claude/],
		["any level for cursor in a template", { name: `${runPrefix}-tpl-cursor`, steps: [{ kind: "standalone", description: "x", standaloneRunner: "cursor", standaloneEffort: "high" }] }, /cursor takes no effort level/],
	];
	for (const [label, body, pattern] of templatesCases) {
		const res = await server("POST", "/api/templates", body);
		const err = res.json?.errors?.[0];
		expect(res.status === 400, `${label}: HTTP ${res.status}, not 400 (${json(res.json)})`);
		expect(err && pattern.test(err.message ?? ""), `${label}: the message does not say why: ${json(err)}`);
	}
	expect((await templatesNamed()) === 0, "a refused template of this case was stored");
	rec.checks.push("the template saves refuse 4 cases with 400 and store none");
	const hubDetail = await hubRefusalsC5(runPrefix);
	rec.checks.push("the hub refuses the same mistakes with 400, and stores nothing");
	return `every refusal is a 400 with the reason, on the server and on the hub (${hubDetail}); nothing is stored or queued`;
}

/** C5 on the hub: the same mistakes, refused by the hub's own API with a 400 that says why, and nothing stored there. */
async function hubRefusalsC5(runPrefix) {
	fs.mkdirSync(WORK_DIR, { recursive: true });
	const hubNamed = async () =>
		((await hubCall("GET", "/api/workflows?archived=include")).json?.workflows ?? []).filter((w) => String(w.name ?? "").startsWith(runPrefix)).length;
	const before = await hubNamed();
	const refuseWorkflow = async (label, body, pattern) => {
		const res = await hubCall("POST", "/api/workflows", { name: `${runPrefix}-hub-${label}`, runner: "claude", workdir: WORK_DIR, sandbox: "host", ...body });
		expect(res.status === 400 && pattern.test(String(res.json?.error ?? "")), `the hub's refusal of ${label}: HTTP ${res.status} ${json(res.json)}`);
	};
	await refuseWorkflow("unknown-level", { recoveryEffort: "turbo" }, /turbo/);
	await refuseWorkflow("other-agent-level", { recoveryEffort: "minimal" }, /minimal/);
	expect((await hubNamed()) === before, "a refused hub workflow was created");

	const created = await hubCall("POST", "/api/workflows", { name: `${runPrefix}-hub-holder`, runner: "claude", workdir: WORK_DIR, sandbox: "host" });
	expect(created.status === 200 || created.status === 201, `the hub's holder workflow: HTTP ${created.status} ${json(created.json)}`);
	const holder = created.json.workflow.id;
	HUB_IDS.add(holder);
	const stepsOf = async () => (await hubWorkflow(holder))?.steps?.length ?? null;
	const stepsBefore = await stepsOf();
	const stepsPath = `/api/workflows/${encodeURIComponent(holder)}/steps`;

	const agentStep = await hubCall("POST", stepsPath, { description: `${runPrefix} agent step`, standaloneEffort: "high" });
	expect(agentStep.status === 400 && /only a standalone step/.test(String(agentStep.json?.error ?? "")), `the hub's refusal of an effort on an agent step: HTTP ${agentStep.status} ${json(agentStep.json)}`);
	const unknown = await hubCall("POST", stepsPath, { description: `${runPrefix} standalone step`, kind: "standalone", standaloneRunner: "claude", standaloneEffort: "turbo" });
	expect(unknown.status === 400 && /turbo/.test(String(unknown.json?.error ?? "")), `the hub's refusal of an unknown level: HTTP ${unknown.status} ${json(unknown.json)}`);
	expect((await stepsOf()) === stepsBefore, "a refused step was stored on the hub");
	return "3 refusals with 400 and nothing stored";
}

/** The old database and the copy of this code that C6 runs on it. */
function writeOldDatabase(tree, dbFile, controlFile) {
	const writer = `
const db = await import("./db.mjs");
db.open(process.env.TARGET_SERVER_DB);
db.createRemoteWorkflow({ id: "wf-old", clientId: "hub-old", name: "Written by main", agent: "claude", recoveryModel: "sonnet", createdAt: "2026-12-01T10:00:00.000Z" });
db.upsertRemoteStep({ remoteId: "wf-old", stepKey: "step-1", kind: "standalone", standalone: { standaloneRunner: "claude", standaloneModel: "opus" }, orderIndex: 0, description: "Written by main", useSubagent: false });
db.upsertRemoteStep({ remoteId: "wf-old", stepKey: "step-2", kind: "task", orderIndex: 1, description: "An agent step" });
`;
	const archive = path.join(tree, "..", "main.tar");
	execFileSync("git", ["-C", REPO_DIR, "archive", "--output", archive, "main"]);
	fs.mkdirSync(tree, { recursive: true });
	execFileSync("tar", ["-xf", archive, "-C", tree]);
	fs.symlinkSync(path.join(REPO_DIR, "node_modules"), path.join(tree, "node_modules"), "dir");
	execFileSync(process.execPath, ["--input-type=module", "--eval", writer], {
		cwd: tree,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TARGET_SERVER_DB: dbFile, TARGET_CONTROL_DB: controlFile, TARGET_SEED_ADMIN_PASSWORD: ADMIN_PASSWORD },
		stdio: "pipe",
	});
}

/** C6: the database of main opens with this code on a loopback port of its own: its data is there, and its efforts read null. */
async function caseC6(rec) {
	const dir = path.join(RUN_DIR, "upgrade");
	fs.mkdirSync(dir, { recursive: true });
	const tree = path.join(dir, "main");
	const dbFile = path.join(dir, "old.db");
	const controlFile = path.join(dir, "control.db");
	writeOldDatabase(tree, dbFile, controlFile);
	rec.checks.push("a database written by the code of main");

	const logFd = fs.openSync(path.join(dir, "server.log"), "w");
	const child = spawn(process.execPath, ["server.mjs"], {
		cwd: REPO_DIR,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: process.env.HOME ?? os.homedir(),
			PORT: UPGRADE_PORT,
			HOST: "127.0.0.1",
			TARGET_SERVER_DB: dbFile,
			TARGET_CONTROL_DB: controlFile,
			TARGET_SEED_ADMIN_PASSWORD: ADMIN_PASSWORD,
			TARGET_MAIL_TRANSPORT: "file",
			TARGET_SKIP_UI_STALE_CHECK: "1",
			TARGET_DEVICE_LINKING_MODE: "optional",
		},
		stdio: ["ignore", logFd, logFd],
	});
	const origin = `http://127.0.0.1:${UPGRADE_PORT}`;
	try {
		const up = await waitFor(async () => {
			try {
				const res = await fetch(new URL("/api/auth/me", origin), { signal: AbortSignal.timeout(2_000) });
				return res.status > 0;
			} catch {
				return null;
			}
		}, 30_000);
		expect(up, `the copy of this code did not start on ${origin} within 30 s`);
		const login = await request(origin, "POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
		expect(login.status === 200, `sign in to the copy: HTTP ${login.status}`);
		const pair = login.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
		expect(pair, "no session cookie from the copy");
		addSecret(pair.slice("target_auth=".length));
		rec.checks.push("the copy of this code starts on the old database and signs in");

		const remote = await request(origin, "GET", "/api/sync/remote-workflows/wf-old", { cookie: pair });
		expect(remote.status === 200, `the old remote workflow: HTTP ${remote.status}`);
		const row = remote.json?.remote_workflow ?? {};
		expect(row.name === "Written by main", `its name is ${json(row.name)}`);
		expect(row.recovery_model === "sonnet", `its recovery model is ${json(row.recovery_model)}`);
		expect(row.recovery_effort === null, `its recovery effort is ${json(row.recovery_effort)}, not null`);
		const steps = remote.json?.steps ?? [];
		expect(steps[0]?.standalone_model === "opus", `its standalone model is ${json(steps[0]?.standalone_model)}`);
		expect(steps[0]?.standalone_effort === null, `its standalone effort is ${json(steps[0]?.standalone_effort)}, not null`);
		expect(steps[1]?.kind === "task", "its agent step is not an agent step");
		rec.checks.push("the old workflow keeps its name, recovery model and step settings; both efforts read null");
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill("SIGTERM");
			await exited;
		}
		fs.closeSync(logFd);
	}

	// The hub: its database from the code of main, opened by this hub's code.
	const hubUp = hubUpgradeCheck(path.join(dir, "hub"));
	expect(
		hubUp.found && hubUp.name === "Written by main" && hubUp.recoveryEffort === null && hubUp.steps?.[0]?.description === "Written by main" && hubUp.steps[0].standaloneEffort === null,
		`the hub's database from main, opened by this hub's code: ${json(hubUp)}`,
	);
	rec.checks.push("the hub's database written by main opens with this hub's code: its workflow and step are kept, and their efforts read null");

	// The running hub: a workflow and a standalone step with no effort read null through its API.
	const hubNull = await hubNullCheck(qa("c6"));
	rec.checks.push("the running hub reads null for a workflow and a standalone step without efforts");
	return `the database of main opens with this code (its data is kept, its efforts read null); the hub's own database from main opens with this hub's code (${json(hubUp.steps?.length ?? 0)} step kept); the running hub reads null (${hubNull})`;
}

/**
 * The hub's database as the code of main wrote it, opened by this hub's code (in child processes, each with its own
 * TARGET_HOME under the run's directory). Returns what the new code reads back: the workflow, its recovery effort and
 * the steps with their standalone efforts.
 */
function hubUpgradeCheck(dir) {
	const home = path.join(dir, "home");
	fs.mkdirSync(home, { recursive: true, mode: 0o700 });
	const tree = path.join(dir, "main");
	const archive = path.join(dir, "main.tar");
	execFileSync("git", ["-C", HUB_REPO, "archive", "--output", archive, "main"]);
	fs.mkdirSync(tree, { recursive: true });
	execFileSync("tar", ["-xf", archive, "-C", tree]);
	fs.symlinkSync(path.join(HUB_REPO, "node_modules"), path.join(tree, "node_modules"), "dir");
	const id = `qa-upgrade-${RUN_ID}`;
	const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? os.homedir(), TARGET_HOME: home };
	const writer = [
		'const db = await import(process.env.HUB_DB);',
		'db.open();',
		'const w = db.insertWorkflow({ id: process.env.WF_ID, name: "Written by main", agentName: "claude", hookUrl: "http://127.0.0.1:9/QA", secret: process.env.WF_SECRET, mdPath: process.env.WF_MD });',
		'db.insertStep(w.id, "Written by main");',
	].join("\n");
	execFileSync(process.execPath, ["--input-type=module", "--eval", writer], {
		cwd: tree,
		env: { ...env, HUB_DB: path.join(tree, "hub", "db.ts"), WF_ID: id, WF_SECRET: randomBytes(8).toString("hex"), WF_MD: path.join(dir, "old.md") },
		stdio: "pipe",
	});
	const reader = [
		'const db = await import(process.env.HUB_DB);',
		'db.open();',
		'const w = db.getWorkflow(process.env.WF_ID);',
		'const steps = db.listSteps(process.env.WF_ID);',
		'process.stdout.write("\\n" + JSON.stringify({ found: Boolean(w), name: w ? w.name : null, recoveryEffort: w ? (w.recoveryEffort ?? null) : "no workflow", steps: steps.map((st) => ({ description: st.description, standaloneEffort: st.standaloneEffort ?? null })) }));',
	].join("\n");
	const out = execFileSync(process.execPath, ["--input-type=module", "--eval", reader], {
		cwd: HUB_REPO,
		env: { ...env, HUB_DB: path.join(HUB_REPO, "hub", "db.ts"), WF_ID: id },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return JSON.parse(out.trim().split("\n").pop());
}

/** A workflow of the running hub without any effort, with a standalone step without one: both read null. */
async function hubNullCheck(runPrefix) {
	fs.mkdirSync(WORK_DIR, { recursive: true });
	const created = await hubCall("POST", "/api/workflows", { name: `${runPrefix}-hub-null`, runner: "claude", workdir: WORK_DIR, sandbox: "host" });
	expect(created.status === 200 || created.status === 201, `the hub's workflow without efforts: HTTP ${created.status} ${json(created.json)}`);
	const id = created.json.workflow.id;
	HUB_IDS.add(id);
	const description = `${runPrefix} standalone step`;
	const step = await hubCall("POST", `/api/workflows/${encodeURIComponent(id)}/steps`, { description, kind: "standalone", standaloneRunner: "claude" });
	expect(step.status === 200 || step.status === 201, `the hub's standalone step without an effort: HTTP ${step.status} ${json(step.json)}`);
	const detail = await hubWorkflow(id);
	expect(detail?.workflow?.recoveryEffort === null, `the hub reads recovery effort ${json(detail?.workflow?.recoveryEffort)} for a workflow without one`);
	const hubStep = hubStepNamed(detail, description);
	expect(hubStep && hubStep.standaloneEffort === null, `the hub reads standalone effort ${json(hubStep?.standaloneEffort)} for a step without one`);
	return "recovery effort null, standalone effort null";
}

// --- Cleanup: the QA- data only -----------------------------------------------------------

const QA_CLIENTS = "(SELECT id FROM clients WHERE name LIKE 'QA-%')";
/** The linked devices and link requests of this run, as the purge names them. */
const deviceIds = () => DEVICES.map((d) => d.id);
const requestIds = () => DEVICES.map((d) => d.requestId);
const inList = (values) => `(${values.map(() => "?").join(",")})`;
const QA_REMOTES = `(SELECT id FROM remote_workflows WHERE name LIKE 'QA-%' OR client_id IN ${QA_CLIENTS})`;

/**
 * The purge of the throwaway database, in dependency order: the rows that point at QA- clients and remotes go first.
 * The events are those of the QA- instance and of the hub workflows this run made (HUB_IDS).
 */
function purgeDatabase() {
	const hubIds = [...HUB_IDS];
	const hubWhere = hubIds.length > 0 ? `OR workflow_id IN (${hubIds.map(() => "?").join(",")})` : "";
	const db = new DatabaseSync(SERVER_DB);
	const deleted = {};
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		db.exec("BEGIN IMMEDIATE");
		const run = (table, sql, params = []) => {
			deleted[table] = Number(db.prepare(sql).run(...params).changes);
		};
		run("commands", `DELETE FROM commands WHERE client_id IN ${QA_CLIENTS} OR remote_id IN ${QA_REMOTES}`);
		run("sync_events", `DELETE FROM sync_events WHERE client_id IN ${QA_CLIENTS}`);
		run("remote_resources", `DELETE FROM remote_resources WHERE client_id IN ${QA_CLIENTS}`);
		run("remote_workflow_steps", `DELETE FROM remote_workflow_steps WHERE remote_id IN ${QA_REMOTES}`);
		run("remote_workflows", `DELETE FROM remote_workflows WHERE id IN ${QA_REMOTES}`);
		run("clients", "DELETE FROM clients WHERE name LIKE 'QA-%'");
		run("events", `DELETE FROM events WHERE instance_id LIKE 'QA-%' ${hubWhere}`, hubIds);
		run("instances", "DELETE FROM instances WHERE instance_id LIKE 'QA-%'");
		const devices = deviceIds();
		const requests = requestIds();
		if (devices.length > 0) {
			run("device_request_nonces", `DELETE FROM device_request_nonces WHERE device_id IN ${inList(devices)}`, devices);
			run("device_audit", `DELETE FROM device_audit WHERE device_id IN ${inList(devices)} OR request_id IN ${inList(requests)}`, [...devices, ...requests]);
			run("device_credentials", `DELETE FROM device_credentials WHERE device_id IN ${inList(devices)}`, devices);
			run("device_link_requests", `DELETE FROM device_link_requests WHERE id IN ${inList(requests)}`, requests);
			run("linked_devices", `DELETE FROM linked_devices WHERE id IN ${inList(devices)}`, devices);
		}
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	} finally {
		db.close();
	}
	return deleted;
}

/** The QA- rows still in the throwaway database and on both sides, after the cleanup: every count must be 0. */
async function leftovers() {
	const hubIds = [...HUB_IDS];
	const hubWhere = hubIds.length > 0 ? `OR workflow_id IN (${hubIds.map(() => "?").join(",")})` : "";
	const left = {
		remoteWorkflows: ((await server("GET", "/api/sync/remote-workflows")).json?.remote_workflows ?? []).filter((r) => isQa(r.name)).length,
		templates: ((await server("GET", "/api/templates?limit=500")).json?.templates ?? []).filter((t) => isQa(t.name)).length,
		hubWorkflows: ((await hubCall("GET", "/api/workflows?archived=include")).json?.workflows ?? []).filter((w) => isQa(w.name)).length,
		hubTemplates: ((await hubCall("GET", "/api/templates")).json?.templates ?? []).filter((t) => isQa(t.name)).length,
	};
	const db = new DatabaseSync(SERVER_DB);
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		left.clients = Number(db.prepare("SELECT COUNT(*) AS n FROM clients WHERE name LIKE 'QA-%'").get().n);
		const devices = deviceIds();
		left.linkedDevices = devices.length === 0 ? 0 : Number(db.prepare(`SELECT COUNT(*) AS n FROM linked_devices WHERE id IN ${inList(devices)}`).get(...devices).n);
		left.events = Number(db.prepare(`SELECT COUNT(*) AS n FROM events WHERE instance_id LIKE 'QA-%' ${hubWhere}`).get(...hubIds).n);
	} finally {
		db.close();
	}
	return left;
}

/**
 * The hub is put back as it was before the link: its .env, its sync setting, and its report switched off (the report's
 * token is never returned by the hub, so it cannot be put back; the report is off instead).
 */
async function restoreHubLinks() {
	const out = { env: null, sync: null, report: null };
	if (HUB_ENV_WRITTEN) {
		if (HUB_ENV_BEFORE === null) fs.rmSync(HUB_ENV_FILE, { force: true });
		else fs.writeFileSync(HUB_ENV_FILE, HUB_ENV_BEFORE, { mode: 0o600 });
		out.env = HUB_ENV_BEFORE === null ? "removed (there was none)" : "restored";
	}
	const syncEnabled = results.link.baseline?.syncSettings?.enabled;
	if (typeof syncEnabled === "boolean") {
		const res = await hubCall("PUT", "/api/settings/sync", { enabled: syncEnabled });
		out.sync = { enabled: syncEnabled, status: res.status };
	}
	const reportBefore = results.link.baseline?.report ?? {};
	const res = await hubCall("PUT", "/api/settings/report", { enabled: false, url: reportBefore.url ?? "", intervalMs: reportBefore.intervalMs ?? 60_000 });
	out.report = { enabled: false, status: res.status };
	return out;
}

/**
 * Deletes the QA- data of this run and of earlier runs: the remotes (through the server, and the database for what the
 * hub has not acked), the QA- workflows and templates of both sides, the QA- rows of the database, and the hub's link to
 * the server. Every count left must be 0 for the cleanup to be ok.
 */
async function cleanup() {
	const report = { kept: false, cleanupOk: false, remotes: [], hubWorkflows: [], templates: [], hubTemplates: [], db: null, hub: null, left: null };
	if (KEEP_DATA) {
		// QA_KEEP_DATA=1: the data and the hub's links stay for the browser cases C7 and C8.
		return { ...report, kept: true, cleanupOk: true, why: "QA_KEEP_DATA=1: the QA- data and the hub's links are kept for the browser cases" };
	}
	// 1. Every hub workflow this run or an earlier one made is known before anything is deleted: its events go with it.
	const remotes = ((await server("GET", "/api/sync/remote-workflows")).json?.remote_workflows ?? []).filter((r) => isQa(r.name));
	for (const remote of remotes) {
		const detail = await remoteDetail(remote.id);
		if (detail?.remote_workflow?.local_id) HUB_IDS.add(detail.remote_workflow.local_id);
	}
	const hubWorkflows = ((await hubCall("GET", "/api/workflows?archived=include")).json?.workflows ?? []).filter((w) => isQa(w.name));
	for (const workflow of hubWorkflows) HUB_IDS.add(workflow.id);

	// 2. The remotes: through the server (the hub deletes its copies when it applies the delete), and the database below.
	for (const remote of remotes) {
		const del = await server("DELETE", `/api/sync/remote-workflows/${encodeURIComponent(remote.id)}`);
		report.remotes.push({ name: remote.name, deleted: del.status < 300 });
	}
	await waitFor(async () => (((await server("GET", "/api/sync/remote-workflows")).json?.remote_workflows ?? []).some((r) => isQa(r.name)) ? null : true), 30_000);

	// 3. The QA- workflows of the hub, the QA- templates of the server and of the hub.
	for (const workflow of hubWorkflows) {
		const del = await hubCall("DELETE", `/api/workflows/${encodeURIComponent(workflow.id)}`);
		report.hubWorkflows.push({ name: workflow.name, deleted: del.status < 300 });
	}
	for (const template of ((await server("GET", "/api/templates?limit=500")).json?.templates ?? []).filter((t) => isQa(t.name))) {
		const del = await server("DELETE", `/api/templates/${encodeURIComponent(template.id)}`);
		report.templates.push({ name: template.name, deleted: del.status < 300 });
	}
	for (const template of ((await hubCall("GET", "/api/templates")).json?.templates ?? []).filter((t) => isQa(t.name))) {
		const del = await hubCall("DELETE", `/api/templates/${encodeURIComponent(template.id)}`);
		report.hubTemplates.push({ name: template.name, deleted: del.status < 300 });
	}

	// 4. The linked devices are revoked (through the API, which archives their clients), then the database is purged.
	for (const device of DEVICES) {
		const revoked = await server("POST", `/api/device-links/devices/${encodeURIComponent(device.id)}/revoke`, { reason: "QA cleanup" });
		report.devices = [...(report.devices ?? []), { name: device.name, revoked: revoked.status < 300 }];
	}
	// 5. The database: the QA- clients (their commands, events and resources with them), the remotes, the events, the devices.
	report.db = purgeDatabase();

	// 6. The hub is unlinked as it was before this run.
	report.hub = await restoreHubLinks();

	// 7. What is left must be nothing.
	report.left = await leftovers();
	report.cleanupOk = Object.values(report.left).every((n) => n === 0);
	return report;
}

// --- The run ------------------------------------------------------------------------------

const RUN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), `agent-effort-qa-${RUN_ID}-`));

async function main() {
	let linkError = null;
	try {
		await signIn();
		say(`signed in to ${SERVER} as ${ADMIN_EMAIL}`);
		await linkReport();
		LINK.client = await linkSync();
		say(`the hub is linked: report to ${INGEST_URL}, sync client ${LINK.client.name}`);
	} catch (err) {
		linkError = err instanceof CaseFailure ? err.message : `error: ${err?.message ?? String(err)}`;
		say(`NOTE the hub could not be linked: ${linkError}`);
		results.notes.push(`the hub could not be linked: ${linkError}`);
	}

	const runOne = async ([id]) => {
		const rec = results.cases.find((c) => c.id === id);
		try {
			// C5 builds its refusals on the linked sync client (LINK.client), so only C6, which needs no link, runs unlinked.
			expect(!linkError || id === "C6", `the hub is not linked: ${linkError}`);
			const runner = { C1: caseC1, C2: caseC2, C3: caseC3, C4: caseC4, C5: caseC5, C6: caseC6 }[id];
			const detail = await runner(rec);
			rec.ok = true;
			rec.detail = detail ?? "";
		} catch (err) {
			rec.ok = false;
			rec.detail = err instanceof CaseFailure ? err.message : `error: ${err?.message ?? String(err)}`;
		}
		writeResults();
	};
	await Promise.all(CASES.map(runOne));

	try {
		results.cleanup = await cleanup();
		say(`cleanup: ${json({ kept: results.cleanup.kept, db: results.cleanup.db, left: results.cleanup.left })}`);
	} catch (err) {
		results.notes.push(`cleanup stopped: ${err?.message ?? String(err)}`);
		say(`NOTE cleanup stopped: ${err?.message ?? String(err)}`);
	}
	fs.rmSync(RUN_DIR, { recursive: true, force: true });

	for (const rec of results.cases) say(`${rec.ok ? "PASS" : "FAIL"} ${rec.id} ${rec.title}${rec.ok ? "" : `: ${rec.detail}`}`);
	const passed = results.cases.filter((c) => c.ok === true).length;
	const failed = results.cases.length - passed;
	// The QA- data must be gone: the remotes of this run, and (unless kept) its events.
	const cleanupOk = results.cleanup?.cleanupOk === true;
	say(`QA CLEANUP ${cleanupOk ? "ok" : "LEFT QA DATA"}: ${json(results.cleanup?.left ?? results.cleanup?.why ?? null)}`);
	results.summary = { planned: results.cases.length, passed, failed, cleanupOk };
	results.finishedAt = new Date().toISOString();
	writeResults();
	say(`QA SUMMARY planned=${results.cases.length} passed=${passed} failed=${failed}`);
	process.exitCode = failed === 0 && cleanupOk ? 0 : 1;
}

await main();
