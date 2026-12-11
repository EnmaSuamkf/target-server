#!/usr/bin/env node
/**
 * Standalone steps — QA API cases S1–S5 (workflow "Standalone steps 2/2 ·
 * target-server (sync, templates, dashboard)"). S6–S8 are browser cases and are
 * not part of this script, but they use the data it leaves behind.
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 node QA/standalone-steps/server-cases.mjs
 *
 * Safety. It runs against the THROWAWAY stack only:
 *   - it refuses to run (exit 2) unless QA_BASE_URL is http://127.0.0.1:8990;
 *   - the hub is http://127.0.0.1:8993, fixed here: never the live one (8893);
 *   - the hub's admin token is read only from /tmp/target-qa-8993/target/config.json,
 *     never from ~/.target/config.json;
 *   - the only files it writes are server-results.json, next to itself, the
 *     throwaway hub's own .env, and workdirs under /tmp/target-qa-8993/work.
 *
 * Linking. It signs in to the server as the seeded QA admin and points the
 * throwaway hub at it: its report settings (POST /ingest, with the QA ingest
 * token) and its remote sync (TARGET_SYNC_URL / TARGET_SYNC_TOKEN in the hub's
 * .env, which the hub reads again on every sync tick). Both stay pointing at the
 * server when it ends, because the browser cases need the data. The values
 * before and during are in the results file.
 *
 * Cases:
 *   S1 plan fields: the hub's plan reaches the server; an older hub's still reads
 *   S2 a hub without `step_kinds` is refused with 409 and is sent nothing
 *   S3 remote commands: add, edit, and one the hub refuses
 *   S4 templates: create, read, export, import, to the hub, apply
 *   S5 tokens (the only case with a real agent: runner claude, model haiku)
 *
 * S4, "to the hub". A hub pulls the server's catalog (GET /api/sync/catalog) only
 * once it is linked to an account as a device, and device linking is off in the
 * QA environment (TARGET_DEVICE_LINKING_MODE is not set). So S4 takes the file the
 * server exports into the hub through the hub's own import. It also asks the
 * catalog route and records its answer. The steps in that route's answer are
 * covered by test/standalone-steps.test.mjs.
 *
 * Every workflow, template and client is named `QA-…` with a suffix unique to the
 * run, so it can run again on the same /tmp databases.
 *
 * Output: one line per case, `PASS Sn <title>` or `FAIL Sn <title>: <reason>`, then
 * `total=5 passed=N failed=M`. Details, with every secret masked, in
 * server-results.json. Exit 0 only when every case passed. It takes about five
 * minutes: the hub applies one command of a remote workflow per sync tick (10 s).
 *
 * Plain Node >= 24, built-ins only.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "server-results.json");

// --------------------------------------------------------------------------------
// Guard: the throwaway stack, or nothing.

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}

const SERVER_URL = "http://127.0.0.1:8990";
const HUB_URL = "http://127.0.0.1:8993";
const QA_HOME = "/tmp/target-qa-8993";
const HUB_HOME = path.join(QA_HOME, "target");
const HUB_CONFIG = path.join(HUB_HOME, "config.json");
const HUB_ENV_FILE = path.join(HUB_HOME, ".env");
const WORK_DIR = path.join(QA_HOME, "work");
const INGEST_URL = `${SERVER_URL}/ingest`;
const INGEST_TOKEN = "qa-ingest-8990";
const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = "qa-admin-8990";

if (process.env.QA_BASE_URL !== SERVER_URL) {
	refuse(`QA_BASE_URL must be ${SERVER_URL} (got ${JSON.stringify(process.env.QA_BASE_URL ?? "")})`);
}
if (Number(process.versions.node.split(".")[0]) < 24) refuse(`Node 24 or later is needed (this is ${process.version})`);
if (!fs.existsSync(HUB_CONFIG)) refuse(`${HUB_CONFIG} does not exist (is the throwaway hub up?)`);
// No link may lead from the throwaway home to the live one (~/.target).
if (fs.realpathSync(HUB_CONFIG) !== HUB_CONFIG) refuse(`${HUB_CONFIG} is a link to another place`);
if (fs.lstatSync(HUB_ENV_FILE, { throwIfNoEntry: false })?.isSymbolicLink()) refuse(`${HUB_ENV_FILE} is a link to another place`);

const HUB_ADMIN_TOKEN = (() => {
	let config;
	try {
		config = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8"));
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
	if (typeof config.adminToken !== "string" || config.adminToken === "") refuse(`no adminToken in ${HUB_CONFIG}`);
	if (config.port !== undefined && String(config.port) !== new URL(HUB_URL).port) refuse(`${HUB_CONFIG} is of a hub on port ${config.port}, not of ${HUB_URL}`);
	return config.adminToken;
})();

// --------------------------------------------------------------------------------
// Constants.

/** Unique to this run, so it never meets the data of an earlier one. */
const RUN_ID = `${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`;
const qaName = (base) => `QA-${base} ${RUN_ID}`;

/** Budget of the real-agent run (S5). */
const RUN_TIMEOUT_MS = 5 * 60_000;
// The hub keeps the reporting interval it read when it started (30 s by default),
// whatever the settings say now: an event can take at least one of those.
const REPORT_TIMEOUT_MS = 150_000;
/** The hub syncs every 10 s, and takes one command of a remote workflow each time. */
const SYNC_TIMEOUT_MS = 180_000;
const POLL_MS = 1_500;

/** A standalone step's four settings: in templates and the dashboard API, and on the wire. */
const CAMEL = ["standaloneRunner", "standaloneModel", "standalonePermissionMode", "standaloneSandbox"];
const WIRE = ["standalone_runner", "standalone_model", "standalone_permission_mode", "standalone_sandbox"];
const INHERITED = [null, null, null, null];

// The texts of the workflow context's case S5, word for word.
const S5_AGENT_TEXT = "Reply with exactly MAIN-READY. Do not use any tool.";
const S5_STANDALONE_TEXT = "Reply with exactly STANDALONE-READY. Do not use any tool.";

// --------------------------------------------------------------------------------
// Masking. Everything written or printed goes through here: the results file is
// committed with the report.

const secrets = new Set([HUB_ADMIN_TOKEN, INGEST_TOKEN, ADMIN_PASSWORD]);
const addSecret = (value) => {
	if (typeof value === "string" && value.length >= 8) secrets.add(value);
};

const SECRET_KEY = /secret|token|password|authorization|cookie|api[-_]?key|credential/i;

function maskText(text) {
	let out = text;
	for (const secret of secrets) out = out.split(secret).join("***");
	return out
		.replace(/\bsync_[0-9a-f]{16,}/gi, "***")
		.replace(/\b(?:gh[opusr]_[A-Za-z0-9]{8,}|github_pat_\w{8,}|sk-[\w-]{16,}|xox[a-z]-[\w-]{8,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)/g, "***")
		.replace(/\b(Bearer\s+)[\w.~+/=-]{6,}/gi, "$1***")
		.replace(/(\\*"[^"\\]*(?:secret|token|password|authorization)[^"\\]*\\*"\s*:\s*\\*")[^"\\]+/gi, "$1***")
		.replace(/\b[0-9a-f]{32,}\b/gi, "***")
		.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, (email) => (email === ADMIN_EMAIL ? email : "***@***"));
}

/** Numbers stay: a token COUNT (`inputTokens`) is not a secret. */
function maskDeep(value, key = "") {
	if (typeof value === "string") return SECRET_KEY.test(key) && value !== "" ? "***" : maskText(value);
	if (Array.isArray(value)) return value.map((item) => maskDeep(item, key));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, k)]));
	return value;
}

// --------------------------------------------------------------------------------
// Small helpers.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = () => new Date().toISOString();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const json = (value) => JSON.stringify(value);

/** A check that did not hold: its message is the reason the case failed. */
class CaseFailure extends Error {}
function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

/** `value` as it is, or the start of its text when that is longer than `max`. */
function truncate(value, max = 4000) {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	if (text === undefined || text.length <= max) return value;
	return `${text.slice(0, max)}… (${text.length} chars)`;
}

function workdirFor(name) {
	const dir = path.join(WORK_DIR, `${name}-${RUN_ID}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

async function waitFor(predicate, timeoutMs, intervalMs = POLL_MS) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) return null;
		await sleep(intervalMs);
	}
}

/** A step's four settings, as the API names them. An absent one is undefined, never null. */
const settings = (step) => CAMEL.map((key) => step?.[key]);
const wireSettings = (step) => WIRE.map((key) => step?.[key]);
const hasSettings = (step) => [...CAMEL, ...WIRE].some((key) => key in step);
/** The four settings as the API names them, from a list in the order of CAMEL. */
const withSettings = (values) => Object.fromEntries(CAMEL.map((key, i) => [key, values[i]]));

const byDescription = (steps, description) => steps.find((s) => s.description === description) ?? null;

// --------------------------------------------------------------------------------
// Results.

const previousResults = (() => {
	try {
		return JSON.parse(fs.readFileSync(RESULTS_FILE, "utf8"));
	} catch {
		return null;
	}
})();

const linking = {
	serverUrl: SERVER_URL,
	hubUrl: HUB_URL,
	signedInAs: null,
	report: { original: null, before: null, during: null },
	sync: { original: null, before: null, during: null, envFile: HUB_ENV_FILE, clientId: null, client: null },
	after: "left as during: the hub keeps reporting to and syncing with the server, for the browser cases",
};

const results = { startedAt: iso(), finishedAt: null, runId: RUN_ID, total: 0, passed: 0, failed: 0, linking, created: [], setup: null, cases: [] };

function writeResults() {
	try {
		fs.writeFileSync(RESULTS_FILE, `${JSON.stringify(maskDeep(results), null, 2)}\n`);
		return true;
	} catch (err) {
		process.stderr.write(`could not write ${RESULTS_FILE}: ${String(err)}\n`);
		return false;
	}
}

function newContext(id) {
	return { id, requests: [], details: {} };
}

/** Every QA- record made, for the browser cases and for the report. */
function remember(ctx, what, where, name, id, more = {}) {
	results.created.push({ case: ctx.id, what, where, name, id, ...more });
}

// --------------------------------------------------------------------------------
// HTTP.

/** The session of the QA admin on the server (set by signIn). */
let serverSession = null;

/**
 * One HTTP call, recorded on the case. target: "hub" (its admin token), "server"
 * (the QA admin's session), "ingest" (the ingest token), "client" (a sync
 * client's token, given as `bearer`) or "none".
 */
async function call(ctx, target, method, urlPath, body, { bearer, log = true } = {}) {
	const headers = { accept: "application/json" };
	if (body !== undefined) headers["content-type"] = "application/json";
	if (target === "hub") headers.authorization = `Bearer ${HUB_ADMIN_TOKEN}`;
	else if (target === "server" && serverSession) headers.cookie = `target_auth=${serverSession}`;
	else if (target === "ingest") headers.authorization = `Bearer ${INGEST_TOKEN}`;
	else if (target === "client") headers.authorization = `Bearer ${bearer}`;
	const started = Date.now();
	let status = 0;
	let answer = null;
	let text = "";
	let setCookie = [];
	try {
		const res = await fetch(`${target === "hub" ? HUB_URL : SERVER_URL}${urlPath}`, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(60_000),
		});
		status = res.status;
		setCookie = res.headers.getSetCookie();
		text = await res.text();
		try {
			answer = text ? JSON.parse(text) : null;
		} catch {
			answer = null;
		}
	} catch (err) {
		text = `transport error: ${String(err)}`;
	}
	// Before anything of it is recorded.
	addSecret(answer?.client_token);
	if (log) {
		ctx.requests.push({
			at: iso(),
			target,
			method,
			path: urlPath,
			body: truncate(maskDeep(body)),
			status,
			response: truncate(maskDeep(answer ?? text)),
			ms: Date.now() - started,
		});
	}
	return { status, json: answer, text, setCookie };
}

const hub = (ctx, method, urlPath, body, options) => call(ctx, "hub", method, urlPath, body, options);
const server = (ctx, method, urlPath, body, options) => call(ctx, "server", method, urlPath, body, options);

function expectStatus(res, expected, what) {
	const list = Array.isArray(expected) ? expected : [expected];
	check(list.includes(res.status), `${what}: expected HTTP ${list.join("/")}, got ${res.status} ${json(truncate(res.json ?? res.text, 400))}`);
	return res.json;
}

// --- The server -------------------------------------------------------------------

/** A workflow as the dashboard reads it, or null while the server does not know it. */
async function serverWorkflow(ctx, workflowId, { log = false } = {}) {
	const res = await server(ctx, "GET", `/api/workflows/${encodeURIComponent(workflowId)}`, undefined, { log });
	if (res.status !== 200 || !res.json?.workflow) return null;
	return { workflow: res.json.workflow, steps: (res.json.steps ?? []).filter((s) => s.kind !== "context"), usage: res.json.usage ?? null };
}

async function remoteDetail(ctx, remoteId, { log = false } = {}) {
	const res = await server(ctx, "GET", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}`, undefined, { log });
	return res.status === 200 ? res.json : null;
}

async function createRemote(ctx, body) {
	const res = await server(ctx, "POST", "/api/sync/remote-workflows", body);
	const id = res.json?.remote_workflow?.id;
	if (id) remember(ctx, "remote workflow", "server", body.name, id, { clientId: body.client_id });
	return res;
}

async function newRemote(ctx, body) {
	const answer = expectStatus(await createRemote(ctx, body), 201, `server: create the remote workflow ${body.name}`);
	check(answer?.remote_workflow?.id, `server: create the remote workflow ${body.name}: no workflow in the answer`);
	return answer;
}

const sendCommand = (ctx, remoteId, type, payload) => server(ctx, "POST", `/api/sync/remote-workflows/${remoteId}/commands`, { type, payload });
const applyTemplate = (ctx, remoteId, templateId) => server(ctx, "POST", `/api/sync/remote-workflows/${remoteId}/steps/from-template`, { template_id: templateId });

async function queueCommand(ctx, remoteId, type, payload) {
	const command = expectStatus(await sendCommand(ctx, remoteId, type, payload), 201, `server: queue ${type}`)?.command;
	check(command?.id, `server: queue ${type}: no command in the answer`);
	return command;
}

async function createTemplate(ctx, body) {
	const template = expectStatus(await server(ctx, "POST", "/api/templates", body), 201, `server: create the template ${body.name}`)?.template;
	check(template?.id, `server: create the template ${body.name}: no template in the answer`);
	remember(ctx, "template", "server", body.name, template.id);
	return template;
}

/** The next free `step-N` of a remote workflow, as the dashboard picks it. */
const nextStepKey = (steps) => `step-${Math.max(0, ...steps.map((s) => Number(/^step-(\d+)$/.exec(s.step_key)?.[1] ?? 0))) + 1}`;

/** Commands the hub refused: it says so in a `command.ack` event, with its error. */
async function refusedCommands(ctx, remoteId, { log = false } = {}) {
	const res = await server(ctx, "GET", `/api/sync/events?remote_id=${encodeURIComponent(remoteId)}&limit=200`, undefined, { log });
	return (res.json?.events ?? []).filter((e) => e.type === "command.ack" && e.payload?.status === "failed").map((e) => e.payload);
}

/** Waits until the hub has answered for every queued command of a remote workflow. */
async function waitRemoteApplied(ctx, remoteId, what) {
	const detail = await waitFor(async () => {
		const d = await remoteDetail(ctx, remoteId);
		return d?.remote_workflow?.local_id && (d.pending_commands ?? []).length === 0 ? d : null;
	}, SYNC_TIMEOUT_MS);
	if (!detail) {
		const last = await remoteDetail(ctx, remoteId, { log: true });
		check(
			false,
			`${what}: the hub did not answer for the queued commands within ${SYNC_TIMEOUT_MS / 1000}s (local_id ${last?.remote_workflow?.local_id ?? "none"}, pending ${json((last?.pending_commands ?? []).map((c) => [c.type, c.status]))}, refused ${json(await refusedCommands(ctx, remoteId))})`,
		);
	}
	return detail;
}

// --- The hub ------------------------------------------------------------------------

async function hubWorkflow(ctx, workflowId, { log = false } = {}) {
	const res = await hub(ctx, "GET", `/api/workflows/${encodeURIComponent(workflowId)}`, undefined, { log });
	if (res.status !== 200 || !res.json?.workflow) return null;
	// "context" is the hub's own step, which carries the workflow's background.
	return { workflow: res.json.workflow, steps: (res.json.steps ?? []).filter((s) => s.kind !== "context") };
}

async function hubCreateWorkflow(ctx, body) {
	const workflow = expectStatus(await hub(ctx, "POST", "/api/workflows", body), [200, 201], `hub: create the workflow ${body.name}`)?.workflow;
	check(workflow?.id, `hub: create the workflow ${body.name}: no workflow in the answer`);
	remember(ctx, "workflow", "hub", body.name, workflow.id);
	return workflow;
}

async function hubAddStep(ctx, workflowId, body) {
	const step = expectStatus(await hub(ctx, "POST", `/api/workflows/${workflowId}/steps`, body), [200, 201], `hub: add a step to ${workflowId}`)?.step;
	check(step?.id, "hub: add a step: no step in the answer");
	return step;
}

/** Waits until `pick(steps)` of a hub workflow is something, and returns it. */
async function waitHubSteps(ctx, localId, pick, what, remoteId = null) {
	const found = await waitFor(async () => {
		const d = await hubWorkflow(ctx, localId);
		return d ? pick(d.steps) : null;
	}, SYNC_TIMEOUT_MS);
	// Read once more, so that what the case saw is in its record.
	const last = await hubWorkflow(ctx, localId, { log: true });
	if (!found) {
		const refused = remoteId ? await refusedCommands(ctx, remoteId, { log: true }) : [];
		check(false, `${what}: not on the hub after ${SYNC_TIMEOUT_MS / 1000}s. It has ${json((last?.steps ?? []).map((s) => [s.kind, s.description, ...settings(s)]))}; refused commands: ${json(refused)}`);
	}
	return found;
}

// --------------------------------------------------------------------------------
// Setup: the server sign-in, and the hub linked to the server.

async function signIn(ctx) {
	const res = await call(ctx, "none", "POST", "/api/auth/login", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
	expectStatus(res, 200, `sign in as ${ADMIN_EMAIL}`);
	check(!res.json?.selectOrg, "sign in: the server asked to pick an organisation (a single-org QA server was expected)");
	const cookie = res.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
	check(cookie, "sign in: no target_auth session cookie in the answer");
	serverSession = cookie.slice("target_auth=".length);
	addSecret(serverSession);
	addSecret(decodeURIComponent(serverSession));
	const me = expectStatus(await server(ctx, "GET", "/api/auth/me"), 200, "read /api/auth/me with the session");
	linking.signedInAs = { email: me?.user?.email ?? null, role: me?.user?.role ?? null };
}

/** Points the throwaway hub's reporting at the server's /ingest, with the QA ingest token. */
async function linkReport(ctx) {
	const before = expectStatus(await hub(ctx, "GET", "/api/settings/report"), 200, "hub: read the report settings")?.settings ?? null;
	linking.report.before = before;
	// On a second run "before" is what the first one left: keep what was there at first.
	linking.report.original = before?.url === INGEST_URL ? (previousResults?.linking?.report?.original ?? null) : before;
	const put = await hub(ctx, "PUT", "/api/settings/report", { enabled: true, url: INGEST_URL, token: INGEST_TOKEN, intervalMs: 1000 });
	linking.report.during = expectStatus(put, 200, "hub: save the report settings")?.settings ?? null;
	check(linking.report.during?.enabled === true && linking.report.during?.url === INGEST_URL, `hub: reporting is not on after the save: ${json(linking.report.during)}`);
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

/** What the .env says of remote sync: the token only as "set" or not. */
const envState = (text) => ({ exists: text !== null, url: envValue(text, "TARGET_SYNC_URL"), hasToken: Boolean(envValue(text, "TARGET_SYNC_TOKEN")) });

const SYNC_CLIENT_NAME = "QA-hub-8993";

/** A sync client registered here, as a hub registers itself. */
async function registerClient(ctx, name, capabilities) {
	const answer = expectStatus(await call(ctx, "none", "POST", "/api/sync/register", { name, ...(capabilities ? { capabilities } : {}) }), 201, `server: register the sync client ${name}`);
	check(answer?.client_id && answer?.client_token, `server: register the sync client ${name}: no id or token in the answer`);
	remember(ctx, "sync client", "server", name, answer.client_id);
	return { id: answer.client_id, token: answer.client_token };
}

/**
 * Links the throwaway hub's remote sync to the server: a sync client registered
 * here, its token and the server's URL in the hub's own .env, and sync turned on
 * in the hub. Then it waits for the hub's own heartbeat.
 *
 * A token already in that .env is used again while the server takes it: a running
 * hub keeps the first TARGET_SYNC_* it read, because an .env never overrides a
 * variable that is already set.
 */
async function linkSync(ctx) {
	const env = readEnvFile();
	const before = { settings: (await hub(ctx, "GET", "/api/settings/sync")).json?.settings ?? null, env: envState(env) };
	linking.sync.before = before;
	const linkedBefore = before.env.url?.replace(/\/+$/, "") === SERVER_URL;
	linking.sync.original = linkedBefore ? (previousResults?.linking?.sync?.original ?? null) : before;

	let token = null;
	let clientId = null;
	if (linkedBefore && before.env.hasToken) {
		const known = envValue(env, "TARGET_SYNC_TOKEN");
		addSecret(known);
		const heartbeat = await call(ctx, "client", "POST", "/api/sync/heartbeat", { status: "idle" }, { bearer: known });
		if (heartbeat.status === 200) token = known;
	}
	const reused = token !== null;
	if (!reused) {
		const client = await registerClient(ctx, `${SYNC_CLIENT_NAME} ${RUN_ID}`);
		token = client.token;
		clientId = client.id;
		fs.writeFileSync(HUB_ENV_FILE, withEnvValues(env, { TARGET_SYNC_URL: SERVER_URL, TARGET_SYNC_TOKEN: token }), { mode: 0o600 });
	}
	const enabled = expectStatus(await hub(ctx, "PUT", "/api/settings/sync", { enabled: true }), 200, "hub: turn remote sync on")?.settings ?? null;
	linking.sync.during = { settings: enabled, env: envState(readEnvFile()), tokenReused: reused };

	// From here on, a newer heartbeat that lists commands is the hub's own.
	await sleep(1_100);
	const since = iso();
	const listed = await waitFor(async () => {
		const res = await server(ctx, "GET", "/api/sync/clients", undefined, { log: false });
		return (res.json?.clients ?? []).find(
			(c) =>
				(clientId ? c.id === clientId : String(c.name ?? "").startsWith(`${SYNC_CLIENT_NAME} `)) &&
				(c.last_seen_at ?? "") > since &&
				(c.capabilities?.commands ?? []).includes("step.add"),
		);
	}, SYNC_TIMEOUT_MS);
	check(
		listed,
		`remote sync: the throwaway hub is not listed as a sync client after ${SYNC_TIMEOUT_MS / 1000}s. A running hub keeps the TARGET_SYNC_URL and TARGET_SYNC_TOKEN it read first: if ${HUB_ENV_FILE} had others before (it had ${json(before.env)}), the QA stack needs a restart`,
	);
	linking.sync.clientId = listed.id;
	linking.sync.client = { id: listed.id, name: listed.name, lastSeenAt: listed.last_seen_at, stepKinds: listed.capabilities.step_kinds, commands: listed.capabilities.commands, resources: listed.capabilities.resources };
}

/** The throwaway hub's sync client. */
const hubClientId = () => linking.sync.clientId;

// --------------------------------------------------------------------------------
// S1 — Plan fields.

async function caseS1(ctx) {
	const name = qaName("s1");
	const own = ["claude", "sonnet", "readOnly", "host"];
	const workflow = await hubCreateWorkflow(ctx, { name, workdir: workdirFor("s1"), runner: "claude", model: "haiku", sandbox: "host" });
	ctx.details.workflowId = workflow.id;
	const agent = await hubAddStep(ctx, workflow.id, { description: `QA-s1 agent step ${RUN_ID}` });
	const set = await hubAddStep(ctx, workflow.id, { kind: "standalone", description: `QA-s1 standalone step with its own settings ${RUN_ID}`, ...withSettings(own) });
	const plain = await hubAddStep(ctx, workflow.id, { kind: "standalone", description: `QA-s1 standalone step that inherits everything ${RUN_ID}` });
	const ids = [agent.id, set.id, plain.id];

	const started = Date.now();
	const read = await waitFor(async () => {
		const d = await serverWorkflow(ctx, workflow.id);
		return d?.workflow.hasPlan && ids.every((id) => d.steps.some((s) => s.stepId === id)) ? d : null;
	}, REPORT_TIMEOUT_MS);
	await serverWorkflow(ctx, workflow.id, { log: true });
	check(read, `the hub's plan of ${name} did not reach the server within ${REPORT_TIMEOUT_MS / 1000}s (is the hub reporting to ${INGEST_URL}?)`);
	const steps = ids.map((id) => read.steps.find((s) => s.stepId === id));
	ctx.details.reportedAfterMs = Date.now() - started;
	ctx.details.server = steps.map((s) => ({ kind: s.kind, hasSettings: hasSettings(s), settings: settings(s) }));
	check(steps[0].kind === "task" && !hasSettings(steps[0]), `agent step: expected kind task and no standalone settings, got ${json(ctx.details.server[0])}`);
	check(steps[1].kind === "standalone" && same(settings(steps[1]), own), `standalone step with settings: expected ${json(own)}, got ${json(ctx.details.server[1])}`);
	check(steps[2].kind === "standalone" && CAMEL.every((key) => key in steps[2]) && same(settings(steps[2]), INHERITED), `standalone step without settings: expected four nulls, got ${json(ctx.details.server[2])}`);

	// The same from an older hub: no kind, and none of the fields.
	const oldName = qaName("s1-old-hub");
	const oldWorkflow = crypto.randomUUID();
	const oldStep = crypto.randomUUID();
	const oldText = "QA-s1 step of an older hub";
	const now = iso();
	const event = (kind, data) => ({ id: crypto.randomUUID(), kind, workflow_id: oldWorkflow, created_at: now, data });
	const ack = expectStatus(
		await call(ctx, "ingest", "POST", "/ingest", {
			batch_id: crypto.randomUUID(),
			instance_id: `QA-old-hub-${RUN_ID}`,
			version: "0.0.0-qa-old",
			sent_at: now,
			events: [
				event("workflow.created", { name: oldName, agent: "claude", sandbox: "host" }),
				event("step.added", { step_id: oldStep, order_index: 0, description: oldText }),
				event("workflow.plan", { name: oldName, status: "draft", steps: [{ step_id: oldStep, order_index: 0, description: oldText, status: "pending", max_retries: 1 }] }),
			],
		}),
		200,
		"older hub's batch",
	);
	check((ack?.rejected ?? []).length === 0, `older hub's batch: the server rejected ${json(ack?.rejected)}`);
	remember(ctx, "workflow", "server (ingested)", oldName, oldWorkflow);
	const old = await serverWorkflow(ctx, oldWorkflow, { log: true });
	check(old, "older hub: the server does not have its workflow");
	ctx.details.oldHub = { workflowId: oldWorkflow, name: old.workflow.name, status: old.workflow.status, steps: old.steps };
	check(old.workflow.name === oldName && old.workflow.status === "draft" && old.workflow.hasPlan === true, `older hub's workflow: ${json([old.workflow.name, old.workflow.status, old.workflow.hasPlan])}`);
	const [step] = old.steps;
	check(old.steps.length === 1 && step.stepId === oldStep && step.description === oldText && step.status === "pending" && step.maxRetries === 1, `older hub's step: ${json(old.steps)}`);
	check(step.kind === "task" && !hasSettings(step), `older hub's step: expected kind task and no standalone settings, got ${json(step)}`);
}

// --------------------------------------------------------------------------------
// S2 — Hub without support.

/**
 * All a hub can advertise but the kinds of step it runs. It takes templates, so
 * that when one is refused it can only be for the standalone step in it.
 */
const OLD_HUB = {
	commands: ["workflow.create", "workflow.create_with_steps", "workflow.set_context", "step.add", "step.edit", "template.upsert", "template.delete"],
	runners: [{ id: "claude", installed: true }],
	resources: { version: 2, templates: true, tcp_tools: true, resource_sets: true },
};
const STEP_KINDS = ["task", "command", "standalone"];

/** What every request of S2 is about: one way to send a standalone step to a client. */
function standaloneRequests(ctx, { clientId, remoteId, agentKey, addKey, addText, template, tag }) {
	return [
		["add a standalone step", "step.add", () => sendCommand(ctx, remoteId, "step.add", { step_key: addKey, kind: "standalone", description: addText, use_subagent: false })],
		["turn an agent step into a standalone one", "step.edit", () => sendCommand(ctx, remoteId, "step.edit", { step_key: agentKey, kind: "standalone" })],
		["create a workflow with a standalone step", "step.add", () => createRemote(ctx, { client_id: clientId, name: qaName(`s2-${tag}-with-step`), agent: "claude", steps: [{ kind: "standalone", description: addText }] })],
		["create a workflow from a template that has one", "step.add", () => createRemote(ctx, { client_id: clientId, name: qaName(`s2-${tag}-from-template`), agent: "claude", template_id: template.id })],
		["apply a template that has one", "step.add", () => applyTemplate(ctx, remoteId, template.id)],
	];
}

/** The same for a template given to the client itself. */
function templateRequests(ctx, { clientId, template }) {
	const resource = { id: template.id, name: template.name, data: { tags: template.tags, steps: template.steps } };
	return [
		["create a template that has one on the client", "template.upsert", () => server(ctx, "POST", `/api/sync/clients/${clientId}/templates`, { resource })],
		["import a template that has one to the client", "template.upsert", () => server(ctx, "POST", `/api/sync/clients/${clientId}/templates/import`, { contract_version: "sync/v2", domain: "templates", resources: [resource] })],
	];
}

/** Takes and acknowledges all that is queued for a client, as a hub does. Returns the commands. */
async function drainCommands(ctx, client) {
	const taken = [];
	for (let round = 0; round < 30; round++) {
		const commands = expectStatus(await call(ctx, "client", "GET", "/api/sync/commands?limit=50", undefined, { bearer: client.token }), 200, "read the client's queue")?.commands ?? [];
		if (commands.length === 0) return taken;
		for (const command of commands) {
			taken.push(command);
			const body = { status: "applied", ...(command.remote_id ? { remote_id: command.remote_id } : {}), ...(command.type === "workflow.create" ? { local_id: crypto.randomUUID() } : {}) };
			expectStatus(await call(ctx, "client", "POST", `/api/sync/commands/${command.id}/ack`, body, { bearer: client.token }), 200, `acknowledge ${command.type}`);
		}
	}
	throw new CaseFailure("the client's queue never ends");
}

/** All the server keeps of a client that a refused request could have changed. */
async function clientState(ctx, clientId, remoteId) {
	const list = expectStatus(await server(ctx, "GET", `/api/sync/remote-workflows?client_id=${encodeURIComponent(clientId)}`), 200, "list the client's remote workflows");
	const detail = await remoteDetail(ctx, remoteId, { log: true });
	check(detail, `the remote workflow ${remoteId} is not readable`);
	const templates = expectStatus(await server(ctx, "GET", `/api/sync/clients/${clientId}/templates`), 200, "list the client's templates");
	return {
		remoteWorkflows: (list?.remote_workflows ?? []).map((w) => w.id).sort(),
		steps: detail.steps.map((s) => [s.step_key, s.kind, s.description]),
		pending: (detail.pending_commands ?? []).map((c) => c.type),
		templates: (templates?.resources ?? []).map((t) => t.id),
	};
}

async function caseS2(ctx) {
	const agentText = `QA-s2 agent step ${RUN_ID}`;
	const addText = `QA-s2 standalone step ${RUN_ID}`;
	const plainText = `QA-s2 agent step added later ${RUN_ID}`;
	const templateAgentText = `QA-s2 template agent step ${RUN_ID}`;
	const templateText = `QA-s2 template standalone step ${RUN_ID}`;
	const template = await createTemplate(ctx, {
		name: qaName("s2-template"),
		tags: ["qa"],
		steps: [
			{ description: templateAgentText, useSubagent: false },
			{ kind: "standalone", description: templateText },
		],
	});
	ctx.details.templateId = template.id;

	// --- The hub that does not run them.
	const old = await registerClient(ctx, qaName("old-hub"), OLD_HUB);
	const oldRemote = await newRemote(ctx, { client_id: old.id, name: qaName("s2-old-hub"), agent: "claude", steps: [{ description: agentText }] });
	const oldRemoteId = oldRemote.remote_workflow.id;
	await drainCommands(ctx, old);
	const before = await clientState(ctx, old.id, oldRemoteId);
	const listed = expectStatus(await server(ctx, "GET", "/api/sync/clients"), 200, "list the sync clients")?.clients?.find((c) => c.id === old.id);
	ctx.details.oldHub = { clientId: old.id, remoteId: oldRemoteId, stepKinds: listed?.capabilities?.step_kinds, before, refused: [] };
	check(same(listed?.capabilities?.step_kinds, []), `QA-old-hub: the server lists its step kinds as ${json(listed?.capabilities?.step_kinds)}, expected none`);
	check(before.steps.length === 1 && before.steps[0][1] === "task" && before.pending.length === 0, `QA-old-hub: unexpected state at the start: ${json(before)}`);

	const oldStep = { clientId: old.id, remoteId: oldRemoteId, agentKey: before.steps[0][0], addKey: nextStepKey([{ step_key: before.steps[0][0] }]), addText, template, tag: "old-hub" };
	for (const [what, command, send] of [...standaloneRequests(ctx, oldStep), ...templateRequests(ctx, oldStep)]) {
		const res = await send();
		ctx.details.oldHub.refused.push({ what, status: res.status, body: res.json });
		check(res.status === 409 && res.json?.error === "capability_unsupported", `QA-old-hub, ${what}: expected 409 capability_unsupported, got ${res.status} ${json(truncate(res.json ?? res.text, 300))}`);
		check(same(res.json.required, { step_kinds: ["standalone"], command }), `QA-old-hub, ${what}: refused for another reason: ${json(res.json)}`);
	}
	const after = await clientState(ctx, old.id, oldRemoteId);
	const queued = await drainCommands(ctx, old);
	ctx.details.oldHub.after = after;
	ctx.details.oldHub.queuedAfterRefusals = queued.map((c) => c.type);
	check(queued.length === 0, `QA-old-hub: the refused requests queued ${json(queued.map((c) => [c.type, c.payload]))}`);
	check(same(after, before), `QA-old-hub: the refused requests changed something: ${json(before)} → ${json(after)}`);

	// A step that is not standalone still goes through.
	await queueCommand(ctx, oldRemoteId, "step.add", { step_key: oldStep.addKey, description: plainText });
	const plain = await drainCommands(ctx, old);
	check(plain.length === 1 && plain[0].type === "step.add" && plain[0].payload?.description === plainText, `QA-old-hub, an agent step: its queue has ${json(plain.map((c) => [c.type, c.payload]))}`);
	const oldSteps = (await remoteDetail(ctx, oldRemoteId, { log: true }))?.steps ?? [];
	check(byDescription(oldSteps, plainText)?.kind === "task", `QA-old-hub, an agent step: the server has ${json(oldSteps.map((s) => [s.kind, s.description]))}`);

	// --- The throwaway hub, which does.
	const clientId = hubClientId();
	const kinds = linking.sync.client.stepKinds;
	check(same(kinds, STEP_KINDS), `throwaway hub: it advertises the step kinds ${json(kinds)}, expected ${json(STEP_KINDS)}`);
	const remote = await newRemote(ctx, { client_id: clientId, name: qaName("s2-hub"), agent: "claude", steps: [{ description: agentText }] });
	const remoteId = remote.remote_workflow.id;
	let detail = await remoteDetail(ctx, remoteId);
	const hubStep = { clientId, remoteId, agentKey: detail.steps[0].step_key, addKey: nextStepKey(detail.steps), addText, template, tag: "hub" };
	ctx.details.hub = { clientId, remoteId, stepKinds: kinds, accepted: [] };
	const made = [];
	for (const [what, , send] of standaloneRequests(ctx, hubStep)) {
		const res = await send();
		ctx.details.hub.accepted.push({ what, status: res.status });
		expectStatus(res, 201, `throwaway hub, ${what}`);
		if (what.startsWith("create a workflow")) made.push([what, res.json.remote_workflow.id]);
	}
	detail = await remoteDetail(ctx, remoteId);
	await queueCommand(ctx, remoteId, "step.add", { step_key: nextStepKey(detail.steps), description: plainText });

	// And the hub runs them as such.
	detail = await waitRemoteApplied(ctx, remoteId, "throwaway hub");
	const wanted = [
		[agentText, "standalone"],
		[addText, "standalone"],
		[templateAgentText, "task"],
		[templateText, "standalone"],
		[plainText, "task"],
	];
	const onHub = await waitHubSteps(
		ctx,
		detail.remote_workflow.local_id,
		(steps) => (wanted.every(([text, kind]) => byDescription(steps, text)?.kind === kind) ? steps : null),
		`throwaway hub: the steps ${json(wanted)}`,
		remoteId,
	);
	ctx.details.hub.localId = detail.remote_workflow.local_id;
	ctx.details.hub.steps = onHub.map((s) => [s.kind, s.description]);
	for (const [what, id] of made) {
		const d = await waitRemoteApplied(ctx, id, `throwaway hub, ${what}`);
		const text = what.includes("template") ? templateText : addText;
		await waitHubSteps(ctx, d.remote_workflow.local_id, (steps) => (byDescription(steps, text)?.kind === "standalone" ? steps : null), `throwaway hub, ${what}`, id);
	}

	// A template given to the client itself. Today's hub takes no template this way
	// (it pulls the catalog), so this is the same client as QA-old-hub, but with the
	// step kinds: only they differ, and only they decide.
	const fresh = await registerClient(ctx, qaName("new-hub"), { ...OLD_HUB, step_kinds: STEP_KINDS });
	ctx.details.newHub = { clientId: fresh.id, accepted: [] };
	for (const [what, , send] of templateRequests(ctx, { clientId: fresh.id, template })) {
		const res = await send();
		ctx.details.newHub.accepted.push({ what, status: res.status });
		expectStatus(res, 201, `QA-new-hub, ${what}`);
	}
	const taken = await drainCommands(ctx, fresh);
	check(taken.length === 2 && taken.every((c) => c.type === "template.upsert" && c.payload?.resource?.data?.steps?.[1]?.kind === "standalone"), `QA-new-hub: its queue has ${json(taken.map((c) => [c.type, c.payload]))}`);
	// The throwaway hub's own answer: accepted if it takes templates; if not, refused for that and never for the step.
	const takesTemplates = linking.sync.client.resources?.templates === true && linking.sync.client.commands.includes("template.upsert");
	ctx.details.hub.takesTemplatesByCommand = takesTemplates;
	for (const [what, , send] of templateRequests(ctx, { clientId, template })) {
		const res = await send();
		ctx.details.hub.accepted.push({ what, status: res.status, body: res.json });
		if (takesTemplates) expectStatus(res, 201, `throwaway hub, ${what}`);
		else check(res.status === 409 && res.json?.required?.domain === "templates" && !res.json.required.step_kinds, `throwaway hub, ${what}: it runs standalone steps, but got ${res.status} ${json(res.json)}`);
	}
}

// --------------------------------------------------------------------------------
// S3 — Remote commands.

async function caseS3(ctx) {
	const agentText = `QA-s3 agent step ${RUN_ID}`;
	const text = `QA-s3 standalone step ${RUN_ID}`;
	const badText = `QA-s3 standalone step that asks for too much ${RUN_ID}`;
	const remote = await newRemote(ctx, { client_id: hubClientId(), name: qaName("s3"), agent: "claude", steps: [{ description: agentText }] });
	const remoteId = remote.remote_workflow.id;
	let detail = await waitRemoteApplied(ctx, remoteId, "create");
	const localId = detail.remote_workflow.local_id;
	ctx.details.remoteId = remoteId;
	ctx.details.localId = localId;
	const atStart = await hubWorkflow(ctx, localId, { log: true });
	check(atStart?.workflow.sandbox === "docker", `the hub's workflow runs in ${json(atStart?.workflow.sandbox)}, expected docker`);
	ctx.details.hub = { sandbox: atStart.workflow.sandbox, permissionMode: atStart.workflow.permissionMode, reads: [] };

	/** The step on the hub, once its settings are these, and then on the server. */
	const readBack = async (what, expected) => {
		const step = await waitHubSteps(
			ctx,
			localId,
			(steps) => {
				const s = byDescription(steps, text);
				return s?.kind === "standalone" && same(settings(s), expected) ? s : null;
			},
			`${what}: a standalone step with ${json(expected)}`,
			remoteId,
		);
		ctx.details.hub.reads.push({ what, kind: step.kind, useSubagent: step.useSubagent, settings: settings(step) });
		check(step.useSubagent === false, `${what}: on the hub the step has a subagent`);
		const onServer = byDescription((await waitRemoteApplied(ctx, remoteId, what)).steps, text);
		check(onServer?.kind === "standalone" && same(wireSettings(onServer), expected), `${what}: the server has ${json([onServer?.kind, ...wireSettings(onServer)])}, the hub ${json(expected)}`);
	};

	const key = nextStepKey(detail.steps);
	await queueCommand(ctx, remoteId, "step.add", { step_key: key, kind: "standalone", description: text, use_subagent: false, standalone_model: "sonnet", standalone_permission_mode: "readOnly" });
	await readBack("add", [null, "sonnet", "readOnly", null]);

	// Another model, and nothing else: what the edit leaves out is kept.
	await queueCommand(ctx, remoteId, "step.edit", { step_key: key, standalone_model: "haiku" });
	await readBack("edit the model", [null, "haiku", "readOnly", null]);
	// Null is inherited again.
	await queueCommand(ctx, remoteId, "step.edit", { step_key: key, standalone_permission_mode: null });
	await readBack("permission mode back to null", [null, "haiku", null, null]);

	// More than the workflow has: out of its docker sandbox.
	detail = await remoteDetail(ctx, remoteId);
	const bad = await queueCommand(ctx, remoteId, "step.add", { step_key: nextStepKey(detail.steps), kind: "standalone", description: badText, use_subagent: false, standalone_sandbox: "host" });
	const refused = await waitFor(async () => (await refusedCommands(ctx, remoteId)).find((p) => p.command_id === bad.id), SYNC_TIMEOUT_MS);
	await refusedCommands(ctx, remoteId, { log: true });
	detail = await remoteDetail(ctx, remoteId, { log: true });
	ctx.details.refused = { commandId: bad.id, ack: refused };
	check(refused, `the command that asks for too much did not end as failed on the server within ${SYNC_TIMEOUT_MS / 1000}s`);
	check(/standaloneSandbox "host".*docker sandbox/s.test(refused.error?.message ?? ""), `the failed command does not carry the hub's error: ${json(refused)}`);
	check(!(detail.pending_commands ?? []).some((c) => c.id === bad.id), "the failed command is still pending on the server");
	const atEnd = await hubWorkflow(ctx, localId, { log: true });
	ctx.details.hub.steps = atEnd?.steps.map((s) => [s.kind, s.description, ...settings(s)]);
	check(atEnd && same(atEnd.steps.map((s) => s.description), [agentText, text]), `the hub has the steps ${json(ctx.details.hub.steps)}, expected only the agent step and the first standalone one`);
}

// --------------------------------------------------------------------------------
// S4 — Templates.

async function caseS4(ctx) {
	// What a step of a remote workflow may ask for: it runs in docker, Read-only.
	const own = ["claude", "sonnet", "readOnly", "docker"];
	const agentText = `QA-s4 agent step ${RUN_ID}`;
	const ownText = `QA-s4 standalone step with its own settings ${RUN_ID}`;
	const plainText = `QA-s4 standalone step that inherits everything ${RUN_ID}`;
	ctx.details.points = {};

	/** The same three steps at every point: an agent step, a standalone one with settings, one without. */
	const checkSteps = (point, steps, read = settings) => {
		const seen = [agentText, ownText, plainText].map((text) => {
			const s = byDescription(steps ?? [], text);
			return s ? { kind: s.kind ?? "task", settings: read(s) } : null;
		});
		ctx.details.points[point] = seen;
		check(seen.every(Boolean) && steps.length === 3, `${point}: expected the template's three steps, got ${json((steps ?? []).map((s) => s.description))}`);
		// The hub gives the four settings of any step; the server only a standalone one's.
		check(seen[0].kind === "task" && seen[0].settings.every((v) => v == null), `${point}, agent step: ${json(seen[0])}`);
		check(seen[1].kind === "standalone" && same(seen[1].settings, own), `${point}, standalone step with settings: expected ${json(own)}, got ${json(seen[1])}`);
		check(seen[2].kind === "standalone" && same(seen[2].settings, INHERITED), `${point}, standalone step without settings: expected four nulls, got ${json(seen[2])}`);
	};

	const template = await createTemplate(ctx, {
		name: qaName("s4-template"),
		tags: ["qa"],
		steps: [
			{ description: agentText, useSubagent: false },
			{ kind: "standalone", description: ownText, ...withSettings(own) },
			{ kind: "standalone", description: plainText },
		],
	});
	ctx.details.templateId = template.id;
	checkSteps("created on the server", template.steps);
	const readTemplate = async (id) => expectStatus(await server(ctx, "GET", `/api/templates/${id}`), 200, "server: read the template")?.template;
	checkSteps("read on the server", (await readTemplate(template.id))?.steps);

	const bundle = expectStatus(await server(ctx, "GET", `/api/templates/${template.id}/export`), 200, "server: export the template");
	check(bundle?.kind === "target.templates" && bundle.templates?.length === 1, `server: the exported file is not one template: ${json(truncate(bundle, 300))}`);
	ctx.details.exported = { kind: bundle.kind, schemaVersion: bundle.schemaVersion };
	checkSteps("exported", bundle.templates[0].steps);

	const copyName = qaName("s4-template-imported");
	const copy = expectStatus(await server(ctx, "POST", "/api/templates/import", { ...bundle, templates: [{ ...bundle.templates[0], name: copyName }] }), 201, "server: import the file")?.templates?.[0];
	check(copy?.id && copy.id !== template.id, `server: import the file: ${json(truncate(copy, 300))}`);
	remember(ctx, "template", "server", copyName, copy.id);
	ctx.details.importedId = copy.id;
	checkSteps("imported on the server", copy.steps);
	checkSteps("imported, read on the server", (await readTemplate(copy.id))?.steps);

	// To the hub: with the file the server exports (see the top of this file).
	const catalog = await call(ctx, "client", "GET", "/api/sync/catalog", undefined, { bearer: envValue(readEnvFile(), "TARGET_SYNC_TOKEN") });
	ctx.details.toTheHub = {
		how: "the file the server exports, through the hub's own POST /api/templates/import",
		why: "a hub pulls the server's catalog only once it is linked to an account as a device, and device linking is off in the QA environment",
		catalogAnswer: { status: catalog.status, error: catalog.json?.error ?? null },
	};
	const copyBundle = expectStatus(await server(ctx, "GET", `/api/templates/${copy.id}/export`), 200, "server: export the imported template");
	const hubTemplate = expectStatus(await hub(ctx, "POST", "/api/templates/import", copyBundle), 200, "hub: import the server's file")?.templates?.[0];
	check(hubTemplate?.id, "hub: import the server's file: no template in the answer");
	remember(ctx, "template", "hub", hubTemplate.name, hubTemplate.id);
	ctx.details.hubTemplateId = hubTemplate.id;
	const onHub = expectStatus(await hub(ctx, "GET", `/api/templates/${hubTemplate.id}`), 200, "hub: read the template")?.template;
	check(onHub?.name === copyName, `hub: the template is named ${json(onHub?.name)}, expected ${json(copyName)}`);
	checkSteps("template on the hub", onHub.steps);

	// Applied to a remote workflow: as the server queues it, keeps it, and as the hub has it.
	const remote = await newRemote(ctx, { client_id: hubClientId(), name: qaName("s4-remote"), agent: "claude" });
	const remoteId = remote.remote_workflow.id;
	ctx.details.remoteId = remoteId;
	const applied = expectStatus(await applyTemplate(ctx, remoteId, copy.id), 201, "server: apply the template");
	const payloads = (applied?.commands ?? applied?.step_commands ?? []).map((c) => c.payload);
	checkSteps("queued for the hub", payloads, wireSettings);
	const detail = await waitRemoteApplied(ctx, remoteId, "apply the template");
	checkSteps("remote workflow on the server", detail.steps, wireSettings);
	const localId = detail.remote_workflow.local_id;
	ctx.details.localId = localId;
	const steps = await waitHubSteps(ctx, localId, (list) => ([agentText, ownText, plainText].every((text) => byDescription(list, text)) ? list : null), "the template's steps", remoteId);
	checkSteps("workflow on the hub", steps);
}

// --------------------------------------------------------------------------------
// S5 — Tokens (real Claude).

async function caseS5(ctx) {
	const workflow = await hubCreateWorkflow(ctx, {
		name: qaName("s5"),
		workdir: workdirFor("s5"),
		runner: "claude",
		model: "haiku",
		sandbox: "host",
		permissionMode: "bypassPermissions",
		acceptBypassRisk: true,
	});
	const agent = await hubAddStep(ctx, workflow.id, { description: S5_AGENT_TEXT, useSubagent: false });
	const alone = await hubAddStep(ctx, workflow.id, { kind: "standalone", description: S5_STANDALONE_TEXT });
	ctx.details.workflowId = workflow.id;
	ctx.details.stepIds = { agent: agent.id, standalone: alone.id };
	expectStatus(await hub(ctx, "POST", `/api/workflows/${workflow.id}/start`, { stepIds: [agent.id, alone.id] }), 200, "hub: start the workflow");

	const started = Date.now();
	const run = await waitFor(
		async () => {
			const d = await hubWorkflow(ctx, workflow.id);
			return d && ["completed", "failed"].includes(d.workflow.status) && !d.steps.some((s) => s.status === "running" || s.status === "queued") ? d : null;
		},
		RUN_TIMEOUT_MS,
		2_000,
	);
	const last = await hubWorkflow(ctx, workflow.id, { log: true });
	const state = { status: last?.workflow.status, lastSessionId: last?.workflow.lastSessionId, steps: last?.steps.map((s) => ({ kind: s.kind, status: s.status, sessionId: s.sessionId, result: s.result, error: s.error })) };
	ctx.details.hub = { ...state, ms: Date.now() - started };
	check(run, `the run did not end within ${RUN_TIMEOUT_MS / 60_000} minutes: ${json(state)}`);
	check(run.workflow.status === "completed", `the run ended as ${run.workflow.status}: ${json(state)}`);
	const ranAgent = run.steps.find((s) => s.id === agent.id);
	const ranAlone = run.steps.find((s) => s.id === alone.id);
	check(String(ranAgent?.result ?? "").includes("MAIN-READY") && !String(ranAgent?.result ?? "").includes("STANDALONE-READY"), `the agent step answered ${json(ranAgent?.result)}`);
	check(String(ranAlone?.result ?? "").includes("STANDALONE-READY"), `the standalone step answered ${json(ranAlone?.result)}`);
	const main = ranAgent.sessionId;
	const own = ranAlone.sessionId;
	check(main && own && main !== own, `the two steps do not have a session each: ${json([main, own])}`);

	// The server: wait until it has the usage of both sessions, and the run's end.
	const all = (usage) => [...(usage?.sessions ?? []), ...(usage?.standaloneSessions ?? [])];
	const read = await waitFor(async () => {
		const d = await serverWorkflow(ctx, workflow.id);
		return d && [main, own].every((id) => all(d.usage).some((s) => s.sessionId === id)) && d.workflow.status === "completed" ? d : null;
	}, REPORT_TIMEOUT_MS);
	const seen = await serverWorkflow(ctx, workflow.id, { log: true });
	const pickSession = (s) => ({ sessionId: s.sessionId, standalone: s.standalone, stepId: s.stepId, model: s.model, inputTokens: s.inputTokens, outputTokens: s.outputTokens, contextTokens: s.contextTokens, contextWindow: s.contextWindow });
	const usage = read?.usage ?? seen?.usage;
	ctx.details.server = {
		status: seen?.workflow.status,
		inputTokens: usage?.inputTokens,
		outputTokens: usage?.outputTokens,
		sessions: usage?.sessions?.map(pickSession),
		standaloneSessions: usage?.standaloneSessions?.map(pickSession),
	};
	check(read, `the usage of both sessions and the end of the run did not reach the server within ${REPORT_TIMEOUT_MS / 1000}s: it has ${json(ctx.details.server)}`);

	// The conversation and its context meter: the agent step's session, and no other.
	check(usage.sessions.length === 1 && usage.sessions[0].sessionId === main, `the workflow's conversation: expected only the agent step's session ${main}, got ${json(usage.sessions.map(pickSession))}`);
	check(!usage.sessions[0].standalone && usage.sessions[0].contextTokens > 0, `the context meter: ${json(pickSession(usage.sessions[0]))}`);
	// The standalone step's usage: apart, marked, and with its step.
	const [apart] = usage.standaloneSessions;
	check(usage.standaloneSessions.length === 1 && apart.sessionId === own, `the standalone usage: expected only the session ${own}, got ${json(usage.standaloneSessions.map(pickSession))}`);
	check(apart.standalone === true && apart.stepId === alone.id, `the standalone usage is not marked with its step ${alone.id}: ${json(pickSession(apart))}`);
	// The totals: both.
	const [meter] = usage.sessions;
	check([meter, apart].every((s) => s.inputTokens > 0 && s.outputTokens > 0), `a session without tokens: ${json([meter, apart].map(pickSession))}`);
	const totals = [meter.inputTokens + apart.inputTokens, meter.outputTokens + apart.outputTokens];
	check(same([usage.inputTokens, usage.outputTokens], totals), `the workflow's totals: expected ${json(totals)}, got ${json([usage.inputTokens, usage.outputTokens])}`);
	const list = expectStatus(await server(ctx, "GET", "/api/workflows?limit=200", undefined, { log: false }), 200, "server: list the workflows");
	const row = (list?.workflows ?? []).find((w) => w.workflowId === workflow.id);
	ctx.details.server.listTokens = row?.tokens;
	check(same([row?.tokens?.input, row?.tokens?.output], totals), `the workflow list's totals: expected ${json(totals)}, got ${json(row?.tokens)}`);

	// The steps, and what the hub reported of each.
	const kinds = read.steps.map((s) => [s.stepId, s.kind, s.status]);
	check(same(kinds, [[agent.id, "task", "done"], [alone.id, "standalone", "done"]]), `the server's steps: ${json(kinds)}`);
	const events = expectStatus(await server(ctx, "GET", `/api/events?workflow=${encodeURIComponent(workflow.id)}&kind=usage.snapshot&limit=100`), 200, "server: read the usage events")?.events ?? [];
	ctx.details.server.usageEvents = events.map((e) => ({ sessionId: e.sessionId, standalone: e.data?.standalone, step_id: e.data?.step_id }));
	check(events.some((e) => e.sessionId === own && e.data?.standalone === true && e.data?.step_id === alone.id), `no usage event of the standalone step is marked as such: ${json(ctx.details.server.usageEvents)}`);
	check(events.every((e) => (e.sessionId === own) === (e.data?.standalone === true)), `a usage event is marked wrong: ${json(ctx.details.server.usageEvents)}`);
}

// --------------------------------------------------------------------------------
// Runner.

const CASES = [
	["S1", "Plan fields", caseS1],
	["S2", "Hub without support", caseS2],
	["S3", "Remote commands", caseS3],
	["S4", "Templates", caseS4],
	["S5", "Tokens (real Claude)", caseS5],
];

const reasonOf = (err) => (err instanceof CaseFailure ? err.message : `error: ${String(err?.stack ?? err)}`);
/** One line, whatever the reason holds, with no secret in it. */
const printLine = (text) => process.stdout.write(`${maskText(text).replace(/\s*\n\s*/g, " ")}\n`);

async function main() {
	const setup = newContext("setup");
	results.setup = setup;
	let setupError = null;
	try {
		await signIn(setup);
		await linkReport(setup);
		await linkSync(setup);
	} catch (err) {
		setupError = `setup failed: ${reasonOf(err)}`;
	}
	for (const [id, title, run] of CASES) {
		const ctx = newContext(id);
		const started = Date.now();
		let reason = setupError;
		if (!reason) {
			try {
				await run(ctx);
			} catch (err) {
				reason = reasonOf(err);
			}
		}
		const pass = reason === null;
		results.cases.push({ id, title, pass, reason, ms: Date.now() - started, details: ctx.details, requests: ctx.requests });
		printLine(pass ? `PASS ${id} ${title}` : `FAIL ${id} ${title}: ${reason}`);
		writeResults();
	}
	results.finishedAt = iso();
	results.total = CASES.length;
	results.passed = results.cases.filter((c) => c.pass).length;
	results.failed = results.total - results.passed;
	const written = writeResults();
	printLine(`total=${results.total} passed=${results.passed} failed=${results.failed}`);
	process.exitCode = written && results.failed === 0 ? 0 : 1;
}

main().catch((err) => {
	process.stderr.write(`unexpected error: ${maskText(String(err?.stack ?? err))}\n`);
	results.fatal = String(err?.stack ?? err);
	writeResults();
	process.exit(1);
});
