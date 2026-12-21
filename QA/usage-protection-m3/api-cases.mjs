#!/usr/bin/env node
/**
 * Usage protection, milestone 3 (Target "Usage protection"): the API and end-to-end QA cases
 * C1–C3 and C6–C10 (the browser cases C4, C5 and the server panel checks are run by the QA
 * agent with free-browser, on the data this script leaves while it runs).
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 node QA/usage-protection-m3/api-cases.mjs
 *
 * Environment (the QA gate pipeline exports these):
 *   QA_BASE_URL  the throwaway server (default http://127.0.0.1:8990)
 *   QA_HUB_URL   the throwaway hub (default http://127.0.0.1:8993)
 *   QA_HUB_CONFIG the hub's config.json, with its admin token (default
 *                /tmp/target-qa-8993/target/config.json)
 *   QA_HOME      the throwaway hub's home (default /tmp/target-qa-8993); the simulated limits
 *                file is $QA_HOME/target/quota-simulation.json
 *
 * Safety. It runs against the THROWAWAY stack only and refuses (exit 2) otherwise:
 *   - the server must be http://127.0.0.1:8990 (or localhost), the hub http://127.0.0.1:8993;
 *     any production host, any https, and ports 8893 and 8890 (the live hub and broker) are refused;
 *   - QA_HOME and the hub config must be under /tmp, and the config must be the one of QA_HOME;
 *   - the hub's admin token is read from that config file and never printed or written.
 *
 * What it does, every run (it seeds its own data and links the hub itself):
 *   1. guards, a sign-in to the server as the seeded QA admin, the QA ingest token;
 *   2. C1–C3: fixture events and Targets through /ingest with the QA ingest token, fixture
 *      sync clients (one with and one without workflow.quota_recheck), a limited user;
 *   3. links the throwaway hub the way QA/standalone-steps/server-cases.mjs does: its report settings point
 *      at the server's /ingest, its remote sync at a sync client registered here (.env in its home);
 *   4. C6–C10: remote QA- workflows with one trivial claude step each ("Reply exactly QA-OK"),
 *      the model set to haiku on the hub, simulated limits through $QA_HOME/target/quota-simulation.json
 *      (removed before the run and again at its end; the cases write the usage they need), and the recheck
 *      and pause and resume sent through the server's command route, the one the button uses;
 *   5. cleanup of the QA- data it can delete (remote workflows, hub Targets, the fixture
 *      Target), then the simulated limits file is removed.
 *
 * The launch count (C7, C8, C9): the number of `step.started` events with `phase: "exec"` that the
 * hub reported for the QA workflow, read from the server's GET /api/events. Each QA workflow has one
 * step, so the count is how many times that step was launched. A trivial step that never fails
 * launches once, so the expected count is 1 after the resume and 0 while the usage is over.
 *
 * C2's "counts as active in KPIs and filters": the server has no status-specific KPI or filter
 * (docs/quota-wait.md). C2.1 checks what exists: the waiting workflow is listed with quota_wait, the
 * identity filter keeps it, and the workflows KPI counts the same workflows as the filtered list.
 *
 * Output: `PASS C<n>.<k> <title>` or `FAIL C<n>.<k> <title>: <reason>` per scripted check, then
 * `QA SUMMARY planned=<n> passed=<n> failed=<m>`. Checks that did not run (an earlier step aborted)
 * count as failed. The details, with every secret masked, are written to api-results.json next to
 * this file. Exit code 0 only when failed=0; 1 otherwise; 2 when it refuses to run.
 *
 * Plain Node >= 24, built-ins only.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");

// --- Guards: the throwaway stack, or nothing -------------------------------------------

function refuse(message) {
	process.stderr.write(`api-cases.mjs: refusing to run: ${message}\n`);
	process.exit(2);
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
/** The live hub and broker: never used by QA, whatever the environment says. */
const LIVE_PORTS = new Set(["8893", "8890"]);

function localOrigin(name, value, port) {
	const url = URL.canParse(value) ? new URL(value) : null;
	if (!url) refuse(`${name} is not a URL`);
	if (url.protocol !== "http:") refuse(`${name} must be the throwaway stack over http on 127.0.0.1 (got ${url.protocol}//${url.host})`);
	if (!LOCAL_HOSTS.has(url.hostname)) refuse(`${name} must be 127.0.0.1 or localhost (got ${url.hostname}): production is never used`);
	if (LIVE_PORTS.has(url.port)) refuse(`${name} uses port ${url.port}, the live hub or broker: never used by QA`);
	if (url.port !== port) refuse(`${name} must use port ${port} (got ${url.port || "80"})`);
	return url.origin;
}

const SERVER = localOrigin("QA_BASE_URL", process.env.QA_BASE_URL || "http://127.0.0.1:8990", "8990");
const HUB = localOrigin("QA_HUB_URL", process.env.QA_HUB_URL || "http://127.0.0.1:8993", "8993");
const QA_HOME = path.resolve(process.env.QA_HOME || "/tmp/target-qa-8993");
if (!QA_HOME.startsWith("/tmp/")) refuse(`QA_HOME must be under /tmp (got ${QA_HOME})`);
const HUB_HOME = path.join(QA_HOME, "target");
const HUB_CONFIG = path.resolve(process.env.QA_HUB_CONFIG || path.join(HUB_HOME, "config.json"));
if (HUB_CONFIG !== path.join(HUB_HOME, "config.json")) refuse(`QA_HUB_CONFIG must be ${path.join(HUB_HOME, "config.json")}`);
if (Number(process.versions.node.split(".")[0]) < 24) refuse(`Node 24 or later is needed (this is ${process.version})`);
if (!fs.existsSync(HUB_CONFIG)) refuse(`${HUB_CONFIG} does not exist (is the throwaway hub up?)`);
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

// --- Constants -------------------------------------------------------------------------

const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = "qa-admin-8990";
const INGEST_TOKEN = "qa-ingest-8990";
const HUB_ADMIN_TOKEN = HUB_CONFIG_JSON.adminToken;
const INGEST_URL = `${SERVER}/ingest`;
const SIM_DIR = HUB_HOME;
const SIM_FILE = path.join(SIM_DIR, "quota-simulation.json");
const HUB_ENV_FILE = path.join(HUB_HOME, ".env");

/** Unique to this run: every QA- name carries it, so a run never meets the data of another. */
const RUN_ID = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
const qa = (name) => `QA-${name}-${RUN_ID}`;
/** The instance the fixture events are reported from: the identity filter and the KPI read it. */
const INSTANCE = `QA-usage-m3-${RUN_ID}`;

const REQUEST_TIMEOUT_MS = 20_000;
/** The hub syncs every 10 s and takes one remote command per tick; a create with steps takes a few ticks. */
const SYNC_WAIT_MS = 180_000;
/** A real claude run of one trivial step. */
const RUN_WAIT_MS = 6 * 60_000;
const POLL_MS = 1_500;
/** C6: the wait shows on the server this long after the hub acked the start. */
const WAIT_SHOWN_BUDGET_MS = 30_000;
/** The reply every QA workflow's one step gives. */
const REPLY_TEXT = "Reply exactly QA-OK. Do not use any tool.";
const RESET_AT = () => new Date(Date.now() + 60 * 60_000).toISOString();

// --- Browser holds: the QA agent looks at the QA data while a case waits -----------------
/**
 * With QA_BROWSER_HOLD=1 the run pauses at a named point. It writes $QA_HOME/qa-hold.json (the point and
 * the QA- names and ids it has at that moment, no secrets) and waits until $QA_HOME/qa-release-<point>
 * exists. The browser checks of that point run inside the wait. Off by default: a plain run never waits.
 */
const BROWSER_HOLD = process.env.QA_BROWSER_HOLD === "1";
const HOLD_TIMEOUT_MS = 40 * 60_000;
async function hold(point, facts = {}) {
	if (!BROWSER_HOLD) return;
	const marker = path.join(QA_HOME, "qa-hold.json");
	const release = path.join(QA_HOME, `qa-release-${point}`);
	fs.writeFileSync(marker, `${JSON.stringify({ point, at: new Date().toISOString(), ...facts }, null, 2)}\n`, { mode: 0o600 });
	say(`HOLD ${point}: waiting for ${release}`);
	const released = await waitFor(() => (fs.existsSync(release) ? true : null), HOLD_TIMEOUT_MS, 1_000);
	fs.rmSync(marker, { force: true });
	if (!released) throw new CaseFailure(`hold ${point} was not released within ${HOLD_TIMEOUT_MS / 60_000} minutes`);
	say(`RELEASED ${point}`);
}

/** Every check, in order. A check is PASS or FAIL; one that does not run is FAIL too. */
const CHECKS = [
	["C1.1", "ingest: a wait starts; the workflow shows quota_wait and every quotaWait field of S6"],
	["C1.2", "ingest: an updated wait replaces the first one in the workflow object"],
	["C1.3", "ingest: a cleared wait leaves quotaWait null, and the status follows the next status event"],
	["C1.4", "a plan with quota_wait alone gives the status and the wait, with no events"],
	["C1.5", "a later plan with quota_wait null clears the wait"],
	["C1.6", "the list and the detail show the same quotaWait"],
	["C2.1", "quota_wait is listed with its status, kept by the identity filter, and counted by the workflows KPI"],
	["C2.2", "a schedule change on a quota_wait remote workflow answers 409 remote_workflow_busy, as a running one does"],
	["C2.3", "a failed milestone whose workflow waits for quota reads running in the Targets read model"],
	["C2.4", "a failed milestone whose workflow failed still reads failed"],
	["C3.1", "a user without client.workflows.execute is refused the recheck with 403, and nothing is queued"],
	["C3.2", "a hub without workflow.quota_recheck in its capabilities is refused with 409 capability_unsupported, and nothing is queued"],
	["C3.3", "an admin's recheck is queued (201, pending) on a hub that advertises it"],
	["C6.1", "the throwaway hub is a sync client that advertises workflow.quota_recheck"],
	["C6.2", "a QA- workflow started with simulated 95% five-hour usage shows quota_wait on the server within 30 s of the start ack, with its runner, window, threshold and next check"],
	["C6.3", "the hub and the server agree on the wait's reason, nextCheckAt and checks"],
	["C6.4", "the dashboard's workflow view shows the same wait as the remote view"],
	["C7.1", "a recheck while usage is still over is acked resumed: false, with the hub's wait"],
	["C7.2", "the server shows the new checks count and a newer last check"],
	["C7.3", "the recheck launches nothing on the hub while usage is over"],
	["C8.1", "after usage is renewed, the server's recheck and the hub's own tick launch the deferred step exactly once"],
	["C8.2", "the workflow completes on the hub and on the server"],
	["C8.3", "the server clears the wait (quotaWait null) and shows the final status"],
	["C9.1", "a pause from the server pauses the run on the hub with pausedByOperator, and the server shows it"],
	["C9.2", "after renewal nothing is launched while the workflow is paused"],
	["C9.3", "resume from the server runs the step once, and the server clears the wait"],
	["C10.1", "the Target's milestone reads running (not failed) on the server during the wait"],
	["C10.2", "after the resume the Target's milestone reads done on the server"],
];

// --- Masking: everything written or printed goes through here --------------------------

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
		.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, (email) => (email === ADMIN_EMAIL ? email : "***@***"));
}

function maskDeep(value, key = "") {
	if (typeof value === "string") return SECRET_KEY.test(key) && value !== "" ? "***" : maskText(value);
	if (Array.isArray(value)) return value.map((item) => maskDeep(item, key));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, k)]));
	return value;
}

const say = (line) => process.stdout.write(`${maskText(line).replace(/\s*\n\s*/g, " ").trim()}\n`);

// --- Results ---------------------------------------------------------------------------

const results = {
	runId: RUN_ID,
	startedAt: new Date().toISOString(),
	finishedAt: null,
	server: SERVER,
	hub: HUB,
	summary: null,
	checks: CHECKS.map(([id, title]) => ({ id, title, ok: null, detail: "not reached" })),
	measures: { launches: {}, timingsMs: {} },
	created: [],
	linking: { report: null, sync: null },
	simulation: { removedBefore: false, removedAfter: false },
	cleanup: { remotes: [], hubTargets: [], fixtureTarget: null, residue: [] },
	notes: [],
};
const outcomeOf = (id) => {
	const rec = results.checks.find((c) => c.id === id);
	if (!rec) throw new Error(`unknown check ${id}`);
	return rec;
};

function writeResults() {
	try {
		fs.writeFileSync(RESULTS_FILE, `${JSON.stringify(maskDeep(results), null, 2)}\n`);
	} catch (err) {
		process.stderr.write(`could not write ${RESULTS_FILE}: ${String(err)}\n`);
	}
}

// --- Small helpers ---------------------------------------------------------------------

class CaseFailure extends Error {}
/** A condition a check must meet: its message is the reason the check failed. */
function expect(condition, message) {
	if (!condition) throw new CaseFailure(message);
}
function expectDeep(actual, expected, what) {
	expect(isDeepStrictEqual(actual, expected), `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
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
async function request(origin, method, route, { body, cookie, bearer } = {}) {
	const headers = { accept: "application/json" };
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
	let json = null;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = null;
	}
	return { status: res.status, json, setCookie: res.headers.getSetCookie() };
}

let session = null;
const server = (method, route, body) => request(SERVER, method, route, { cookie: session, body });
const serverAs = (cookie, method, route, body) => request(SERVER, method, route, { cookie, body });
const hub = (method, route, body) => request(HUB, method, route, { bearer: HUB_ADMIN_TOKEN, body });
const syncClient = (token, method, route, body) => request(SERVER, method, route, { bearer: token, body });

async function ingest(events) {
	const res = await request(SERVER, "POST", "/ingest", {
		bearer: INGEST_TOKEN,
		body: { instance_id: INSTANCE, version: "0.0.0-qa", user: { display_name: "QA-user" }, events },
	});
	const ids = events.map((e) => e.id);
	expect(res.status === 200 && isDeepStrictEqual(res.json?.accepted, ids) && (res.json?.rejected ?? []).length === 0, `/ingest did not accept ${ids.length} events: HTTP ${res.status} ${JSON.stringify(res.json ?? null)}`);
}

let eventSeq = 0;
/** A hub event, as the hub reports one. `at` is seconds from now. */
const ev = (kind, workflowId, data, at = 0) => ({ id: `${RUN_ID}-e${String(++eventSeq).padStart(4, "0")}`, kind, workflow_id: workflowId, created_at: iso(at), data });

/** A wait as the hub reports it (contract row S1, snake_case). */
const waitData = (over = {}) => ({
	state: "waiting",
	outcome: null,
	runner: "claude",
	model: "haiku",
	step_id: "QA-step",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "five_hour 95% used",
	threshold_percent: 90,
	blocking_windows: [{ kind: "five_hour", scope: "account", used_percent: 95, resets_at: RESET_AT() }],
	since: iso(-120),
	next_check_at: iso(120),
	last_check_at: iso(-60),
	checks: 1,
	paused_by_operator: false,
	...over,
});

/** The same wait as the dashboard's quotaWait (contract row S6, camelCase). */
function viewOf(d) {
	return {
		runner: d.runner,
		model: d.model,
		stepId: d.step_id,
		operation: { ...d.operation },
		reason: d.reason,
		thresholdPercent: d.threshold_percent,
		blockingWindows: d.blocking_windows.map((w) => ({ kind: w.kind, scope: w.scope, usedPercent: w.used_percent, resetsAt: w.resets_at })),
		since: d.since,
		nextCheckAt: d.next_check_at,
		lastCheckAt: d.last_check_at,
		checks: d.checks,
		pausedByOperator: d.paused_by_operator,
	};
}

const planData = (status, quotaWait) => ({ name: "QA plan", status, status_manual: false, recovery_model: null, steps: [], quota_wait: quotaWait });

async function serverWorkflow(workflowId) {
	const res = await server("GET", `/api/workflows/${encodeURIComponent(workflowId)}`);
	return res.status === 200 ? res.json?.workflow ?? null : null;
}

async function remoteDetail(remoteId) {
	const res = await server("GET", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}`);
	return res.status === 200 ? res.json : null;
}

async function hubWorkflow(localId) {
	const res = await hub("GET", `/api/workflows/${encodeURIComponent(localId)}`);
	return res.status === 200 ? res.json?.workflow ?? null : null;
}

/** The exec-phase `step.started` events the hub reported for one workflow: one per launch of its step. */
async function launches(localId) {
	const res = await server("GET", `/api/events?workflow=${encodeURIComponent(localId)}&kind=step.started&limit=200`);
	expect(res.status === 200, `GET /api/events for ${localId}: HTTP ${res.status}`);
	return (res.json?.events ?? []).filter((e) => e.data?.phase === "exec").length;
}

// --- Simulated limits ------------------------------------------------------------------

/** Writes the claude usage the hub reads: five-hour usage at `percent`. Only while a case needs it. */
function writeSimulation(percent) {
	const stat = fs.lstatSync(SIM_FILE, { throwIfNoEntry: false });
	expect(!stat || !stat.isSymbolicLink(), `${SIM_FILE} is a link: refusing to write through it`);
	fs.mkdirSync(SIM_DIR, { recursive: true });
	const file = {
		ttlSeconds: 2,
		staleLimitSeconds: 60,
		timeoutMs: 5000,
		claude: {
			accountId: "QA-simulated-account",
			plan: "QA",
			answer: { five_hour: { utilization: percent, resets_at: RESET_AT() } },
		},
	};
	fs.writeFileSync(SIM_FILE, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
}

function removeSimulation() {
	fs.rmSync(SIM_FILE, { force: true });
}

// --- Setup: the server session, the hub linked to it -----------------------------------

async function signIn() {
	const res = await request(SERVER, "POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
	expect(res.status === 200, `sign in as ${ADMIN_EMAIL}: HTTP ${res.status}`);
	expect(!res.json?.selectOrg, "the server asked to pick an organisation (a single-org QA server was expected)");
	const pair = res.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
	expect(pair, "no target_auth session cookie in the sign-in answer");
	addSecret(pair.slice("target_auth=".length));
	session = pair;
}

const ENV_KEY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

function readEnv() {
	try {
		return fs.readFileSync(HUB_ENV_FILE, "utf8");
	} catch {
		return "";
	}
}

function envValue(text, key) {
	for (const line of text.split(/\r?\n/)) {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
		if (m && m[1] === key) return m[2].replace(/^(['"])(.*)\1$/, "$2");
	}
	return null;
}

function writeEnv(text, values) {
	const kept = text.split(/\r?\n/).filter((line) => {
		const m = ENV_KEY.exec(line);
		return line !== "" && !(m && m[1] in values);
	});
	fs.writeFileSync(HUB_ENV_FILE, `${[...kept, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join("\n")}\n`, { mode: 0o600 });
}

/** Points the hub's reporting at the server's /ingest, with the QA ingest token. */
async function linkReport() {
	const before = (await hub("GET", "/api/settings/report")).json?.settings ?? null;
	const put = await hub("PUT", "/api/settings/report", { enabled: true, url: INGEST_URL, token: INGEST_TOKEN, intervalMs: 1000 });
	expect(put.status === 200 && put.json?.settings?.enabled === true, `hub: save the report settings: HTTP ${put.status}`);
	results.linking.report = { before, during: put.json.settings, url: INGEST_URL };
	// A running hub may keep the interval it read when it started: C6.2 needs a 1 s report, so say so when it is not.
	if (put.json.settings.intervalMs > 1000) results.notes.push(`the hub reports every ${put.json.settings.intervalMs} ms in its settings; a hub that started earlier keeps its own interval, and C6.2 needs about 1 s`);
}

/** Registers a sync client here and gives the hub its token in its .env, then turns remote sync on. */
async function linkSync() {
	const env = readEnv();
	const linkedBefore = (envValue(env, "TARGET_SYNC_URL") ?? "").replace(/\/+$/, "") === SERVER;
	const known = envValue(env, "TARGET_SYNC_TOKEN");
	let token = null;
	let clientId = null;
	if (linkedBefore && known) {
		addSecret(known);
		const heartbeat = await syncClient(known, "POST", "/api/sync/heartbeat", { status: "idle" });
		if (heartbeat.status === 200) token = known;
	}
	if (!token) {
		const registered = await request(SERVER, "POST", "/api/sync/register", { body: { name: `QA-hub-8993 ${RUN_ID}` } });
		expect(registered.status === 201 && registered.json?.client_token, `register the hub's sync client: HTTP ${registered.status}`);
		token = registered.json.client_token;
		clientId = registered.json.client_id;
		addSecret(token);
		writeEnv(readEnv(), { TARGET_SYNC_URL: SERVER, TARGET_SYNC_TOKEN: token });
	}
	const enabled = await hub("PUT", "/api/settings/sync", { enabled: true });
	expect(enabled.status === 200, `hub: turn remote sync on: HTTP ${enabled.status}`);
	const listed = await waitFor(async () => {
		const res = await server("GET", "/api/sync/clients");
		return (res.json?.clients ?? []).find((c) => (clientId ? c.id === clientId : String(c.name ?? "").startsWith("QA-hub-8993 ")) && (c.capabilities?.commands ?? []).includes("step.add")) ?? null;
	}, SYNC_WAIT_MS);
	expect(listed, `the hub is not listed as a sync client after ${SYNC_WAIT_MS / 1000}s; a running hub keeps the TARGET_SYNC_* it read first`);
	results.linking.sync = { clientId: listed.id, reusedToken: token === known, commands: listed.capabilities.commands };
	return listed;
}

// --- Fixtures: sync clients and remote workflows made here -----------------------------

const state = {
	/** Remote workflows this run created: { remoteId, localId, clientKind: "hub" | "fixture", token? }. */
	remotes: [],
	hubClient: null,
	fixtureClients: null,
	fixtureRemotes: {},
	limitedCookie: null,
	w6: null,
	w9: null,
	w10: null,
	target: null,
	fixtureTargetId: null,
};

async function registerFixtureClient(name, commands) {
	const res = await request(SERVER, "POST", "/api/sync/register", { body: { name: qa(name), capabilities: { commands } } });
	expect(res.status === 201 && res.json?.client_token, `register the fixture client ${name}: HTTP ${res.status}`);
	addSecret(res.json.client_token);
	results.created.push({ what: "sync client (fixture)", name: qa(name), id: res.json.client_id });
	return { id: res.json.client_id, token: res.json.client_token };
}

/** Fixture clients: A advertises the recheck, B is an older hub without it. */
async function fixtureClients() {
	if (state.fixtureClients) return state.fixtureClients;
	const base = ["workflow.create", "step.add", "workflow.start", "workflow.pause", "workflow.resume", "workflow.delete"];
	const a = await registerFixtureClient("client-A", [...base, "workflow.quota_recheck", "workflow.set_schedule"]);
	const b = await registerFixtureClient("client-B", [...base, "workflow.set_schedule"]);
	state.fixtureClients = { a, b };
	return state.fixtureClients;
}

async function fixtureRemote(which) {
	if (state.fixtureRemotes[which]) return state.fixtureRemotes[which];
	const client = (await fixtureClients())[which];
	const created = await server("POST", "/api/sync/remote-workflows", { client_id: client.id, name: qa(`remote-${which}`), agent: "claude" });
	expect(created.status === 201, `create the remote workflow for client ${which}: HTTP ${created.status}`);
	const remoteId = created.json.remote_workflow.id;
	results.created.push({ what: "remote workflow (fixture)", name: qa(`remote-${which}`), id: remoteId, clientId: client.id });
	state.fixtureRemotes[which] = { remoteId, client };
	return state.fixtureRemotes[which];
}

/** Sends a status event for a fixture remote workflow, as its sync client would. */
async function fixtureStatus(which, to) {
	const { remoteId, client } = await fixtureRemote(which);
	const res = await syncClient(client.token, "POST", "/api/sync/events", {
		events: [{ id: `${RUN_ID}-s${++eventSeq}`, type: "workflow.status_changed", remote_id: remoteId, payload: { to } }],
	});
	expect(res.status === 200, `sync event for client ${which}: HTTP ${res.status}`);
}

// --- Cases C1–C3 ----------------------------------------------------------------------

const WF_LIFE = qa("WF-life");
const WF_PLAN = qa("WF-plan");
const WF_WAIT = qa("WF-wait");
const WF_FAILED = qa("WF-failed");
const FIX_TARGET = qa("T-fixture");
const M_WAIT = `${RUN_ID}-m-wait`;
const M_FAILED = `${RUN_ID}-m-failed`;

async function caseC1() {
	const wait = waitData();
	await check("C1.1", async () => {
		await ingest([ev("workflow.created", WF_LIFE, { name: qa("life") }), ev("workflow.status_changed", WF_LIFE, { from: null, to: "quota_wait" }), ev("workflow.quota_wait", WF_LIFE, wait)]);
		const row = await serverWorkflow(WF_LIFE);
		expect(row, "the workflow is not on the server");
		expect(row.status === "quota_wait", `status is ${row.status}`);
		expectDeep(row.quotaWait, viewOf(wait), "quotaWait");
		return "status quota_wait; quotaWait has runner, model, stepId, operation, reason, threshold, windows, times, checks and pausedByOperator";
	});
	await check("C1.2", async () => {
		const updated = waitData({ checks: 2, reason: "five_hour 96% used", last_check_at: iso(-5), blocking_windows: [{ kind: "five_hour", scope: "account", used_percent: 96, resets_at: RESET_AT() }] });
		await ingest([ev("workflow.quota_wait", WF_LIFE, updated)]);
		const row = await serverWorkflow(WF_LIFE);
		expect(row?.status === "quota_wait", `status is ${row?.status}`);
		expectDeep(row.quotaWait, viewOf(updated), "quotaWait after the update");
		return "checks 2, 96% used";
	});
	await check("C1.3", async () => {
		await ingest([ev("workflow.quota_wait", WF_LIFE, { ...wait, state: "cleared", outcome: "resumed" }), ev("workflow.status_changed", WF_LIFE, { from: "quota_wait", to: "running" })]);
		const row = await serverWorkflow(WF_LIFE);
		expect(row?.quotaWait === null, `quotaWait after the clear: ${JSON.stringify(row?.quotaWait)}`);
		expect(row?.status === "running", `status after the next status event: ${row?.status}`);
		return "quotaWait null; status running";
	});
	await check("C1.4", async () => {
		await ingest([ev("workflow.plan", WF_PLAN, planData("quota_wait", wait))]);
		const row = await serverWorkflow(WF_PLAN);
		expect(row?.status === "quota_wait", `status from the plan is ${row?.status}`);
		expectDeep(row.quotaWait, viewOf(wait), "quotaWait from the plan");
		return "a plan with quota_wait alone: status and quotaWait";
	});
	await check("C1.5", async () => {
		await ingest([ev("workflow.plan", WF_PLAN, planData("running", null))]);
		const row = await serverWorkflow(WF_PLAN);
		expect(row?.quotaWait === null, `quotaWait after the plan with null: ${JSON.stringify(row?.quotaWait)}`);
		expect(row?.status === "running", `status after the plan: ${row?.status}`);
		return "the later plan with null clears it";
	});
	await check("C1.6", async () => {
		await ingest([ev("workflow.created", WF_WAIT, { name: qa("wait") }), ev("workflow.status_changed", WF_WAIT, { from: null, to: "quota_wait" }), ev("workflow.quota_wait", WF_WAIT, wait)]);
		const list = await server("GET", "/api/workflows?limit=200");
		const row = (list.json?.workflows ?? []).find((w) => w.workflowId === WF_WAIT);
		const detail = await serverWorkflow(WF_WAIT);
		expect(row && detail, "the workflow is missing from the list or the detail");
		expectDeep(row.quotaWait, detail.quotaWait, "list quotaWait against detail quotaWait");
		expectDeep(row.quotaWait, viewOf(wait), "list quotaWait");
		return "list and detail carry the same quotaWait";
	});
}

async function caseC2() {
	await check("C2.1", async () => {
		const list = await server("GET", "/api/workflows?limit=200");
		const row = (list.json?.workflows ?? []).find((w) => w.workflowId === WF_WAIT);
		expect(row, "the waiting workflow is not in the list");
		expect(row.status === "quota_wait", `status in the list is ${row.status}`);
		// The server has no status-specific KPI or filter (docs/quota-wait.md). What it has: the identity
		// filter and the workflows KPI. Neither may leave out a quota_wait workflow.
		const byInstance = await server("GET", `/api/workflows?limit=200&instance=${encodeURIComponent(INSTANCE)}`);
		const kept = (byInstance.json?.workflows ?? []).find((w) => w.workflowId === WF_WAIT);
		expect(kept?.status === "quota_wait", "the identity filter leaves out the waiting workflow");
		const stats = await server("GET", `/api/stats?instance=${encodeURIComponent(INSTANCE)}`);
		expect(stats.status === 200, `GET /api/stats: HTTP ${stats.status}`);
		const filtered = (byInstance.json?.workflows ?? []).length;
		expect(stats.json?.workflows === filtered, `the workflows KPI counts ${stats.json?.workflows}, the filtered list has ${filtered}`);
		return `listed with quota_wait; kept by the identity filter; the workflows KPI counts the ${filtered} workflows of the filtered list`;
	});
	await check("C2.2", async () => {
		const { remoteId } = await fixtureRemote("a");
		await fixtureStatus("a", "quota_wait");
		const busy = await waitFor(async () => {
			const detail = await remoteDetail(remoteId);
			return detail?.remote_workflow?.status === "quota_wait" ? detail : null;
		}, 60_000);
		expect(busy, "the remote workflow did not reach quota_wait");
		const put = await server("PUT", `/api/sync/remote-workflows/${remoteId}/schedule`, { spec: { kind: "daily", time: "09:00" }, timezone: "Europe/Madrid", include_previous: false });
		expect(put.status === 409 && put.json?.error === "remote_workflow_busy", `schedule on quota_wait: HTTP ${put.status} ${JSON.stringify(put.json)}`);
		await fixtureStatus("a", "running");
		await waitFor(async () => ((await remoteDetail(remoteId))?.remote_workflow?.status === "running" ? true : null), 60_000);
		const running = await server("PUT", `/api/sync/remote-workflows/${remoteId}/schedule`, { spec: { kind: "daily", time: "09:00" }, timezone: "Europe/Madrid", include_previous: false });
		expect(running.status === 409 && running.json?.error === "remote_workflow_busy", `schedule on running (control): HTTP ${running.status} ${JSON.stringify(running.json)}`);
		return `quota_wait: 409 ${put.json.error} (status ${put.json.status}); running control: 409 as well`;
	});
	await check("C2.3", async () => {
		await ingest([ev("workflow.created", WF_FAILED, { name: qa("failed") }), ev("workflow.status_changed", WF_FAILED, { from: "running", to: "failed" })]);
		const data = {
			target_id: FIX_TARGET,
			name: qa("fixture target"),
			status: "active",
			planner_paused: false,
			goal: "QA goal",
			done_criteria: "QA done",
			planner_workflow_id: null,
			release_tag_pattern: "qa-v0.N.0",
			updated_at: iso(),
			milestones: [
				{ milestone_id: M_WAIT, position: 1, title: "QA-M1 waiting for quota", status: "failed", created_by: "operator", workflow_ids: [WF_WAIT] },
				{ milestone_id: M_FAILED, position: 2, title: "QA-M2 failed", status: "failed", created_by: "operator", workflow_ids: [WF_FAILED] },
			],
		};
		await ingest([{ id: `${RUN_ID}-snapshot`, kind: "target.snapshot", created_at: iso(), data }]);
		state.fixtureTargetId = FIX_TARGET;
		const detail = await waitFor(async () => {
			const res = await server("GET", `/api/targets/${encodeURIComponent(FIX_TARGET)}`);
			return res.status === 200 ? res.json : null;
		}, 30_000);
		expect(detail, "the fixture Target is not on the server");
		const milestone = (detail.target?.milestones ?? []).find((m) => m.milestoneId === M_WAIT);
		expect(milestone, "the waiting milestone is missing");
		expect(milestone.status === "running", `the milestone reads ${milestone.status}, not running`);
		return "the failed milestone with a quota_wait workflow reads running";
	});
	await check("C2.4", async () => {
		const detail = await server("GET", `/api/targets/${encodeURIComponent(FIX_TARGET)}`);
		const milestone = (detail.json?.target?.milestones ?? []).find((m) => m.milestoneId === M_FAILED);
		expect(milestone, "the failed milestone is missing");
		expect(milestone.status === "failed", `the milestone with a failed workflow reads ${milestone.status}`);
		return "the failed milestone with a failed workflow stays failed";
	});
	await hold("C2-fixtures", { fixtureTarget: FIX_TARGET, workflows: [WF_LIFE, WF_WAIT, WF_FAILED, WF_PLAN] });
}

async function caseC3() {
	const remoteA = await fixtureRemote("a");
	const remoteB = await fixtureRemote("b");
	const role = await server("POST", "/api/auth/roles", { name: qa("viewer"), permissions: ["client.read", "client.workflows.create", "client.workflows.manage"] });
	expect(role.status === 201, `create the role without execute: HTTP ${role.status}`);
	results.created.push({ what: "role (fixture)", name: qa("viewer"), id: role.json?.role?.id ?? null });
	const email = `qa-viewer-${RUN_ID}@example.com`;
	const invite = await server("POST", "/api/auth/users", { email, role_id: role.json.role.id });
	expect(invite.status === 201 && invite.json?.invite?.setupUrl, `invite the user: HTTP ${invite.status}`);
	state.viewer = { email, userId: invite.json?.user?.id ?? null, roleId: role.json.role.id };
	results.created.push({ what: "user (fixture)", name: email, id: state.viewer.userId });
	const password = `qa-viewer-pass-${RUN_ID}`;
	addSecret(password);
	const token = new URL(invite.json.invite.setupUrl).searchParams.get("token");
	addSecret(token);
	const setup = await request(SERVER, "POST", "/api/auth/setup", { body: { token, password } });
	expect(setup.status === 200, `set the user's password: HTTP ${setup.status}`);
	const cookie = setup.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
	expect(cookie, "no session cookie after the setup");
	addSecret(cookie.slice("target_auth=".length));
	state.limitedCookie = cookie;

	await check("C3.1", async () => {
		const res = await serverAs(cookie, "POST", `/api/sync/remote-workflows/${remoteA.remoteId}/commands`, { type: "workflow.quota_recheck", payload: {} });
		expect(res.status === 403, `a user without execute was answered ${res.status}`);
		expect(res.json?.permission === "client.workflows.execute", `the refusal names ${JSON.stringify(res.json)}`);
		const detail = await remoteDetail(remoteA.remoteId);
		expect((detail?.pending_commands ?? []).every((c) => c.type !== "workflow.quota_recheck"), "a recheck was queued anyway");
		return "403 forbidden for client.workflows.execute; nothing queued";
	});
	await check("C3.2", async () => {
		const res = await server("POST", `/api/sync/remote-workflows/${remoteB.remoteId}/commands`, { type: "workflow.quota_recheck", payload: {} });
		expect(res.status === 409 && res.json?.error === "capability_unsupported", `a hub without the command was answered ${res.status} ${JSON.stringify(res.json)}`);
		expectDeep(res.json?.required, { command: "workflow.quota_recheck" }, "required");
		const detail = await remoteDetail(remoteB.remoteId);
		expect((detail?.pending_commands ?? []).every((c) => c.type !== "workflow.quota_recheck"), "a recheck was queued anyway");
		return "409 capability_unsupported (required.command); nothing queued";
	});
	await check("C3.3", async () => {
		const res = await server("POST", `/api/sync/remote-workflows/${remoteA.remoteId}/commands`, { type: "workflow.quota_recheck", payload: {} });
		expect(res.status === 201, `an admin's recheck was answered ${res.status} ${JSON.stringify(res.json)}`);
		expect(res.json.command?.status === "pending" && res.json.command?.type === "workflow.quota_recheck", `the command is ${JSON.stringify(res.json.command)}`);
		const detail = await remoteDetail(remoteA.remoteId);
		expect((detail?.pending_commands ?? []).some((c) => c.id === res.json.command.id), "the queued recheck is not listed as pending");
		return "201, pending, listed in the pending commands";
	});
}

// --- Hub linking and the hub-backed workflows (C6–C10) ------------------------------------

/** Creates a remote workflow for the hub, waits for the hub to create it, sets its model, starts it. */
async function startWaitingWorkflow(label, { budgetMs }) {
	const created = await server("POST", "/api/sync/remote-workflows", {
		client_id: state.hubClient.id,
		name: qa(label),
		agent: "claude",
		conversation_context: "QA usage protection. Reply exactly as asked.",
		steps: [{ description: REPLY_TEXT, use_subagent: false }],
	});
	expect(created.status === 201, `create ${label}: HTTP ${created.status} ${JSON.stringify(created.json)}`);
	const remoteId = created.json.remote_workflow.id;
	const entry = { label, remoteId, localId: null, clientKind: "hub" };
	state.remotes.push(entry);
	results.created.push({ what: "remote workflow (hub)", name: qa(label), id: remoteId });
	const localId = await waitFor(async () => (await remoteDetail(remoteId))?.remote_workflow?.local_id ?? null, SYNC_WAIT_MS);
	expect(localId, `${label}: the hub did not create the workflow in ${SYNC_WAIT_MS / 1000}s`);
	entry.localId = localId;
	results.created.push({ what: "hub workflow", name: qa(label), id: localId });
	const model = await hub("PATCH", `/api/workflows/${encodeURIComponent(localId)}/model`, { model: "haiku" });
	expect(model.status === 200, `${label}: set the model to haiku: HTTP ${model.status}`);
	const detail = await remoteDetail(remoteId);
	const stepKey = detail?.steps?.[0]?.step_key;
	expect(stepKey, `${label}: the remote step is not on the server`);
	const started = await server("POST", `/api/sync/remote-workflows/${remoteId}/commands`, { type: "workflow.start", payload: { step_keys: [stepKey] } });
	expect(started.status === 201, `${label}: start: HTTP ${started.status} ${JSON.stringify(started.json)}`);
	const commandId = started.json.command.id;
	const acked = await waitFor(async () => {
		const d = await remoteDetail(remoteId);
		const cmd = d?.recent_commands?.find((c) => c.id === commandId);
		return cmd && cmd.status !== "pending" && cmd.status !== "delivered" ? { cmd, at: Date.now() } : null;
	}, SYNC_WAIT_MS);
	expect(acked?.cmd.status === "acked", `${label}: the hub did not ack the start: ${JSON.stringify(acked?.cmd ?? null)}`);
	const shown = await waitFor(async () => {
		const d = await remoteDetail(remoteId);
		return d?.remote_workflow?.quotaWait ? { d, at: Date.now() } : null;
	}, budgetMs);
	return { remoteId, localId, stepKey, ackAt: acked.at, shownAt: shown?.at ?? null, remote: shown?.d?.remote_workflow ?? null, ackCommandId: commandId };
}

/** Waits until the hub and the server both show the workflow finished (completed or failed). */
async function waitEnded(entry) {
	return waitFor(async () => {
		const h = await hubWorkflow(entry.localId);
		const s = await serverWorkflow(entry.localId);
		return h && s && ["completed", "failed"].includes(h.status) && ["completed", "failed"].includes(s.status) ? { hub: h.status, server: s.status } : null;
	}, RUN_WAIT_MS);
}

async function caseC6() {
	await check("C6.1", async () => {
		const threshold = await hub("GET", "/api/settings/quota");
		expect(threshold.status === 200, `hub: read the quota settings: HTTP ${threshold.status}`);
		const set = await hub("PUT", "/api/settings/quota", { enabled: true, thresholdPercent: 90 });
		expect(set.status === 200, `hub: set the threshold to 90: HTTP ${set.status}`);
		results.linking.quotaSettings = { before: threshold.json?.settings ?? null, during: set.json?.settings ?? null };
		state.hubClient = await linkSync();
		await linkReport();
		expect(state.hubClient.capabilities.commands.includes("workflow.quota_recheck"), "the hub does not advertise workflow.quota_recheck");
		return `the hub is sync client ${state.hubClient.id} and advertises workflow.quota_recheck`;
	});
	await check("C6.2", async () => {
		writeSimulation(95);
		const w6 = await startWaitingWorkflow("W6", { budgetMs: WAIT_SHOWN_BUDGET_MS });
		state.w6 = w6;
		expect(w6.shownAt, `the wait did not show on the server within ${WAIT_SHOWN_BUDGET_MS / 1000}s of the start ack`);
		const shownAfterMs = w6.shownAt - w6.ackAt;
		results.measures.timingsMs.waitShownAfterStartAck = shownAfterMs;
		expect(shownAfterMs <= WAIT_SHOWN_BUDGET_MS, `the wait showed ${shownAfterMs} ms after the ack, over ${WAIT_SHOWN_BUDGET_MS} ms`);
		expect(w6.remote.status === "quota_wait", `the remote status is ${w6.remote.status}`);
		const q = w6.remote.quotaWait;
		expect(q.runner === "claude", `runner ${q.runner}`);
		expect(q.thresholdPercent === 90, `threshold ${q.thresholdPercent}`);
		expect(q.blockingWindows.some((w) => w.kind === "five_hour" && w.usedPercent === 95), `windows ${JSON.stringify(q.blockingWindows)}`);
		expect(typeof q.nextCheckAt === "string", "no next check");
		return `quota_wait ${shownAfterMs} ms after the start ack; claude; five_hour 95%; threshold 90; next check ${q.nextCheckAt}`;
	});
	await check("C6.3", async () => {
		const agreed = await waitFor(async () => {
			const h = await hubWorkflow(state.w6.localId);
			const s = (await remoteDetail(state.w6.remoteId))?.remote_workflow?.quotaWait;
			if (!h?.quotaWait || !s) return null;
			const same = h.quotaWait.reason === s.reason && h.quotaWait.nextCheckAt === s.nextCheckAt && h.quotaWait.checks === s.checks;
			return same ? { hub: h.quotaWait, server: s } : null;
		}, 60_000);
		const h = await hubWorkflow(state.w6.localId);
		const s = (await remoteDetail(state.w6.remoteId))?.remote_workflow?.quotaWait ?? null;
		expect(agreed, `the hub and the server differ: hub ${JSON.stringify(h?.quotaWait ?? null)}, server ${JSON.stringify(s)}`);
		return `reason, nextCheckAt and checks agree (checks ${agreed.server.checks})`;
	});
	await check("C6.4", async () => {
		const row = await serverWorkflow(state.w6.localId);
		const remote = (await remoteDetail(state.w6.remoteId))?.remote_workflow;
		expect(row?.status === "quota_wait", `the workflow view reads ${row?.status}`);
		expectDeep(row.quotaWait, remote?.quotaWait, "the workflow view's quotaWait against the remote view's");
		return "the workflow view and the remote view show the same wait";
	});
	await hold("C6-waiting", { remoteWorkflow: qa("W6"), hubWorkflowId: state.w6.localId });
}

async function caseC7() {
	const before = (await remoteDetail(state.w6.remoteId))?.remote_workflow?.quotaWait;
	expect(before, "no wait to recheck");
	state.before7 = { checks: before.checks, lastCheckAt: before.lastCheckAt };
	await check("C7.1", async () => {
		const res = await server("POST", `/api/sync/remote-workflows/${state.w6.remoteId}/commands`, { type: "workflow.quota_recheck", payload: {} });
		expect(res.status === 201, `recheck: HTTP ${res.status} ${JSON.stringify(res.json)}`);
		const commandId = res.json.command.id;
		const cmd = await waitFor(async () => {
			const d = await remoteDetail(state.w6.remoteId);
			const c = d?.recent_commands?.find((x) => x.id === commandId);
			return c && c.status !== "pending" && c.status !== "delivered" ? c : null;
		}, 90_000);
		expect(cmd?.status === "acked", `the hub did not ack the recheck: ${JSON.stringify(cmd ?? null)}`);
		expect(cmd.result?.resumed === false, `resumed is ${JSON.stringify(cmd.result?.resumed)}`);
		expect(cmd.result?.quota_wait && cmd.error === null, `the ack result is ${JSON.stringify(cmd.result)}`);
		state.recheck7 = commandId;
		return `acked: resumed false; the hub's wait with checks ${cmd.result.quota_wait.checks}`;
	});
	await check("C7.2", async () => {
		const shown = await waitFor(async () => {
			const q = (await remoteDetail(state.w6.remoteId))?.remote_workflow?.quotaWait;
			return q && q.checks === state.before7.checks + 1 && q.lastCheckAt > state.before7.lastCheckAt ? q : null;
		}, 60_000);
		expect(shown, "the server did not show the new checks and last check");
		return `checks ${state.before7.checks} -> ${shown.checks}; last check ${shown.lastCheckAt}`;
	});
	await check("C7.3", async () => {
		const count = await launches(state.w6.localId);
		results.measures.launches.W6AfterRecheckWhileOver = count;
		expect(count === 0, `${count} launch(es) of the step while usage is over`);
		return "0 launches while usage is over";
	});
	await hold("C7-still-over", { remoteWorkflow: qa("W6"), hubWorkflowId: state.w6.localId });
}

async function caseC8() {
	await hold("C8-renewed", { remoteWorkflow: qa("W6"), hubWorkflowId: state.w6.localId, note: "usage is still 95 here; the QA agent lowers it to 50 before pressing Recheck now" });
	await check("C8.1", async () => {
		writeSimulation(50);
		const res = await server("POST", `/api/sync/remote-workflows/${state.w6.remoteId}/commands`, { type: "workflow.quota_recheck", payload: {} });
		expect(res.status === 201, `recheck after renewal: HTTP ${res.status}`);
		const ended = await waitEnded(state.w6);
		expect(ended, `the workflow did not end within ${RUN_WAIT_MS / 60_000} minutes`);
		await sleep(3_000);
		const count = await launches(state.w6.localId);
		results.measures.launches.W6 = count;
		expect(count === 1, `the step was launched ${count} time(s), expected exactly 1`);
		return `the step launched once; the server recheck was answered by its own command (${res.json.command.id})`;
	});
	await check("C8.2", async () => {
		const h = await hubWorkflow(state.w6.localId);
		const s = await serverWorkflow(state.w6.localId);
		expect(h?.status === "completed", `the hub reads ${h?.status}`);
		expect(s?.status === "completed", `the server reads ${s?.status}`);
		return "completed on the hub and on the server";
	});
	await check("C8.3", async () => {
		const s = await waitFor(async () => {
			const w = await serverWorkflow(state.w6.localId);
			return w && w.quotaWait === null ? w : null;
		}, 60_000);
		expect(s, "the server still shows a wait");
		expect(s.status === "completed", `the final status on the server is ${s.status}`);
		return "quotaWait null; status completed";
	});
	await hold("C8-final", { remoteWorkflow: qa("W6"), hubWorkflowId: state.w6.localId });
}

async function caseC9() {
	await check("C9.1", async () => {
		writeSimulation(95);
		const w9 = await startWaitingWorkflow("W9", { budgetMs: 60_000 });
		state.w9 = w9;
		expect(w9.shownAt, "the wait of the second workflow did not show on the server");
		const paused = await server("POST", `/api/sync/remote-workflows/${w9.remoteId}/commands`, { type: "workflow.pause", payload: {} });
		expect(paused.status === 201, `pause from the server: HTTP ${paused.status} ${JSON.stringify(paused.json)}`);
		const onHub = await waitFor(async () => {
			const h = await hubWorkflow(w9.localId);
			return h?.status === "paused" && h?.quotaWait?.pausedByOperator === true ? h : null;
		}, 90_000);
		expect(onHub, "the hub did not pause the run with pausedByOperator");
		const onServer = await waitFor(async () => {
			const r = (await remoteDetail(w9.remoteId))?.remote_workflow;
			return r?.status === "paused" && r?.quotaWait?.pausedByOperator === true ? r : null;
		}, 60_000);
		expect(onServer, "the server does not show the pause and pausedByOperator");
		return "paused on the hub and on the server, with pausedByOperator";
	});
	await hold("C9-paused", { remoteWorkflow: qa("W9"), hubWorkflowId: state.w9.localId });
	await check("C9.2", async () => {
		writeSimulation(50);
		await sleep(30_000);
		const count = await launches(state.w9.localId);
		const h = await hubWorkflow(state.w9.localId);
		results.measures.launches.W9WhilePaused = count;
		expect(count === 0, `${count} launch(es) while paused`);
		expect(h?.status === "paused", `the hub reads ${h?.status} after the renewal`);
		return "0 launches while paused, after the usage is renewed";
	});
	await check("C9.3", async () => {
		const res = await server("POST", `/api/sync/remote-workflows/${state.w9.remoteId}/commands`, { type: "workflow.resume", payload: { step_keys: [state.w9.stepKey] } });
		expect(res.status === 201, `resume from the server: HTTP ${res.status} ${JSON.stringify(res.json)}`);
		const ended = await waitEnded(state.w9);
		expect(ended, `the second workflow did not end within ${RUN_WAIT_MS / 60_000} minutes`);
		await sleep(3_000);
		const count = await launches(state.w9.localId);
		results.measures.launches.W9 = count;
		const s = await serverWorkflow(state.w9.localId);
		expect(count === 1, `the step was launched ${count} time(s) after the resume, expected 1`);
		expect(s?.quotaWait === null, `the server still shows a wait: ${JSON.stringify(s?.quotaWait)}`);
		return "the step ran once after the resume; the server cleared the wait";
	});
}

async function caseC10() {
	await check("C10.1", async () => {
		writeSimulation(95);
		const target = await hub("POST", "/api/targets", { name: qa("T-C10"), goal: "QA usage protection milestone", doneCriteria: "QA workflow done" });
		expect(target.status === 201 && target.json?.target?.id, `create the Target on the hub: HTTP ${target.status}`);
		const targetId = target.json.target.id;
		state.target = { id: targetId };
		results.created.push({ what: "target (hub)", name: qa("T-C10"), id: targetId });
		const milestone = await hub("POST", `/api/targets/${targetId}/milestones`, { title: qa("M1 quota wait"), createdBy: "operator" });
		expect(milestone.status === 201 && milestone.json?.milestone?.id, `create the milestone: HTTP ${milestone.status}`);
		const milestoneId = milestone.json.milestone.id;
		const w10 = await startWaitingWorkflow("W10", { budgetMs: 60_000 });
		state.w10 = w10;
		expect(w10.shownAt, "the wait of the Target's workflow did not show on the server");
		const link = await hub("PATCH", `/api/workflows/${encodeURIComponent(w10.localId)}/milestone`, { milestoneId });
		expect(link.status === 200, `link the workflow to the milestone: HTTP ${link.status}`);
		const shown = await waitFor(async () => {
			const res = await server("GET", `/api/targets/${encodeURIComponent(targetId)}`);
			const m = res.json?.target?.milestones?.find((x) => x.milestoneId === milestoneId);
			return m && m.status === "running" ? m : null;
		}, 120_000);
		const detail = await server("GET", `/api/targets/${encodeURIComponent(targetId)}`);
		const m = detail.json?.target?.milestones?.find((x) => x.milestoneId === milestoneId);
		expect(shown, `the milestone reads ${m?.status ?? "nothing"} on the server during the wait`);
		expect(m.status !== "failed", "the milestone reads failed during the wait");
		state.target.milestoneId = milestoneId;
		return "the milestone reads running during the wait, never failed";
	});
	await hold("C10-running", { target: qa("T-C10"), remoteWorkflow: qa("W10"), hubWorkflowId: state.w10.localId });
	await check("C10.2", async () => {
		writeSimulation(50);
		const res = await server("POST", `/api/sync/remote-workflows/${state.w10.remoteId}/commands`, { type: "workflow.quota_recheck", payload: {} });
		expect(res.status === 201, `recheck after renewal: HTTP ${res.status}`);
		const ended = await waitEnded(state.w10);
		expect(ended, `the Target's workflow did not end within ${RUN_WAIT_MS / 60_000} minutes`);
		const done = await waitFor(async () => {
			const detail = await server("GET", `/api/targets/${encodeURIComponent(state.target.id)}`);
			const m = detail.json?.target?.milestones?.find((x) => x.milestoneId === state.target.milestoneId);
			return m && m.status === "done" ? m : null;
		}, 120_000);
		const detail = await server("GET", `/api/targets/${encodeURIComponent(state.target.id)}`);
		const m = detail.json?.target?.milestones?.find((x) => x.milestoneId === state.target.milestoneId);
		expect(done, `the milestone reads ${m?.status ?? "nothing"} after the resume`);
		return "the milestone reads done after the resume";
	});
	await hold("C10-done", { target: qa("T-C10"), remoteWorkflow: qa("W10"), hubWorkflowId: state.w10.localId });
}

// --- Runner ----------------------------------------------------------------------------

async function check(id, fn) {
	const rec = outcomeOf(id);
	try {
		const detail = await fn();
		rec.ok = true;
		rec.detail = detail ?? "";
		say(`PASS ${id} ${rec.title}`);
	} catch (err) {
		rec.ok = false;
		rec.detail = err instanceof CaseFailure ? err.message : `error: ${err?.message ?? String(err)}`;
		say(`FAIL ${id} ${rec.title}: ${rec.detail}`);
	}
	writeResults();
}

async function runCase(name, fn) {
	try {
		await fn();
	} catch (err) {
		const note = `case ${name} stopped: ${err?.message ?? String(err)}`;
		results.notes.push(note);
		say(`NOTE ${note}`);
	}
	writeResults();
}

/** Deletes what this run can delete. Each step is best effort and records its outcome. */
async function cleanup() {
	for (const entry of state.remotes) {
		const del = await server("DELETE", `/api/sync/remote-workflows/${entry.remoteId}`);
		const gone = await waitFor(async () => {
			const res = await server("GET", `/api/sync/remote-workflows/${entry.remoteId}`);
			return res.status === 404 ? true : null;
		}, 180_000);
		results.cleanup.remotes.push({ name: qa(entry.label), delete: del.status, removed: Boolean(gone) });
	}
	for (const which of ["a", "b"]) {
		if (!state.fixtureRemotes[which]) continue;
		const { remoteId, client } = state.fixtureRemotes[which];
		const del = await server("DELETE", `/api/sync/remote-workflows/${remoteId}`);
		// The fixture client has no hub: it claims its own commands and acks them, so the delete lands.
		// The server hands a client one command at a time (the next claim returns the next pending one),
		// so claim and ack in rounds until the remote is gone or no command is left.
		let acked = 0;
		for (let round = 0; round < 10; round += 1) {
			const claimed = await syncClient(client.token, "GET", "/api/sync/commands?limit=50");
			const commands = claimed.json?.commands ?? [];
			if (commands.length === 0) break;
			for (const command of commands) {
				await syncClient(client.token, "POST", `/api/sync/commands/${command.id}/ack`, { status: "applied" });
				acked += 1;
			}
			if ((await server("GET", `/api/sync/remote-workflows/${remoteId}`)).status === 404) break;
		}
		const gone = await waitFor(async () => ((await server("GET", `/api/sync/remote-workflows/${remoteId}`)).status === 404 ? true : null), 60_000);
		results.cleanup.remotes.push({ name: qa(`remote-${which}`), delete: del.status, removed: Boolean(gone), acked });
	}
	if (state.viewer) {
		let userId = state.viewer.userId;
		if (!userId) {
			const listed = await server("GET", "/api/auth/users");
			userId = (listed.json?.users ?? []).find((u) => u.email === state.viewer.email)?.id ?? null;
		}
		const user = userId ? await server("DELETE", `/api/auth/users/${encodeURIComponent(userId)}`) : null;
		const role = await server("DELETE", `/api/auth/roles/${encodeURIComponent(state.viewer.roleId)}`);
		results.cleanup.viewer = { user: user ? user.status : "not found", role: role.status };
	}
	if (state.target?.id) {
		const del = await hub("DELETE", `/api/targets/${encodeURIComponent(state.target.id)}`);
		results.cleanup.hubTargets.push({ name: qa("T-C10"), delete: del.status });
	}
	if (state.fixtureTargetId) {
		await ingest([{ id: `${RUN_ID}-target-removed`, kind: "target.removed", created_at: iso(), data: { target_id: state.fixtureTargetId } }]);
		results.cleanup.fixtureTarget = { id: state.fixtureTargetId, removed: true };
	}
	results.cleanup.residue.push(
		"the fixture events (ingest), the sync events and the two fixture sync clients stay in the throwaway database: the server has no delete route for them, and a fresh database discards them",
		"the hub's reporting and remote sync settings stay pointing at the server, for the browser cases",
	);
}

async function main() {
	removeSimulation();
	results.simulation.removedBefore = true;
	try {
		await signIn();
		say(`signed in to ${SERVER} as ${ADMIN_EMAIL}`);
		await runCase("C1", caseC1);
		await runCase("C2", caseC2);
		await runCase("C3", caseC3);
		await runCase("C6", caseC6);
		await runCase("C7", caseC7);
		await runCase("C8", caseC8);
		await runCase("C9", caseC9);
		await runCase("C10", caseC10);
	} catch (err) {
		results.notes.push(`run stopped: ${err?.message ?? String(err)}`);
		say(`NOTE run stopped: ${err?.message ?? String(err)}`);
	} finally {
		try {
			await cleanup();
		} catch (err) {
			results.notes.push(`cleanup stopped: ${err?.message ?? String(err)}`);
			say(`NOTE cleanup stopped: ${err?.message ?? String(err)}`);
		}
		removeSimulation();
		results.simulation.removedAfter = true;
	}
	const passed = results.checks.filter((c) => c.ok === true).length;
	const failed = results.checks.length - passed;
	results.summary = { planned: results.checks.length, passed, failed };
	results.finishedAt = new Date().toISOString();
	writeResults();
	say(`QA SUMMARY planned=${results.checks.length} passed=${passed} failed=${failed}`);
	process.exitCode = failed === 0 ? 0 : 1;
}

await main();
