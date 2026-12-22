#!/usr/bin/env node
/**
 * Usage protection, milestone 6 (Target "Usage protection"): the API QA cases C1–C6 for the harness and the
 * effective threshold on the dashboard server (docs/quota-wait.md, "The harness and the effective threshold";
 * docs/remote-sync.md, "Quota recheck"). The API parts only: the 390 px and 1440 px dashboard is checked in the
 * browser pass of this QA step.
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 QA_HUB_URL=http://127.0.0.1:8993 \
 *   QA_HUB_CONFIG=/tmp/target-qa-8993/target/config.json QA_HOME=/tmp/target-qa-8993 \
 *   node QA/usage-protection-m6/api-cases.mjs
 *
 * Environment (all four are required; there are no defaults, so a run without them refuses, exit 2):
 *   QA_BASE_URL   the throwaway server, http://127.0.0.1:8990 (or localhost)
 *   QA_HUB_URL    the throwaway hub, http://127.0.0.1:8993 (or localhost)
 *   QA_HUB_CONFIG the throwaway hub's config.json, with its admin token: must be $QA_HOME/target/config.json
 *   QA_HOME       the throwaway hub's home, under /tmp
 *   QA_SERVER_DB  (optional) the throwaway server's database file, under /tmp: its QA- rows are purged before the run,
 *                 and after the run unless QA_KEEP_DATA=1. Without it the purge is skipped and the results say so.
 *   QA_KEEP_DATA  (optional) 1: the run leaves its ingested data in place, for a browser pass on it.
 *   QA_PURGE_ONLY (optional) 1: no case runs; the QA- data of QA_SERVER_DB is removed and checked (api-purge-results.json).
 *
 * Safety. It runs against the THROWAWAY stack only and refuses (exit 2) otherwise, before any request:
 *   - the server must be http://127.0.0.1:8990 (or localhost), the hub http://127.0.0.1:8993;
 *     any production host, any https, and ports 8893 and 8890 (the live hub and broker) are refused;
 *   - QA_HOME and the hub config must be under /tmp, and the config must be the one of QA_HOME;
 *   - the hub's admin token is read from that config file and never printed or written.
 * It starts nothing: it does not start the server or the hub. The readings are simulated: no real Claude,
 * Codex or GitHub Copilot account is read, and no agent run is started. The hub's settings are changed only
 * for the cases that need them (C2 and C3), through the hub's own PUT /api/settings/quota, and every value
 * they change is restored at the end and checked (R1).
 *
 * What it does, every run:
 *   0. guards; a sign-in to the server as the seeded QA admin; a read of the throwaway hub's settings with
 *      its admin token (the baseline, kept for R1); a cleanup of the QA- records of earlier runs (before);
 *   1. C1: a wait of each harness (claude, codex, copilot) reported through /ingest with the harness and
 *      effective_threshold of the default 90: each shows its own harness and effective threshold 90;
 *   2. C2: a copilot wait at 90; then the hub's copilot threshold is set to 80 (still below the 96% reading),
 *      and the next sync reports the wait at 80: the server shows the new effective value, not the old one;
 *   3. C3: the hub's claude override is set to 85 (codex inherits the global 90): a claude wait at 86% shows
 *      effective 85, a codex wait at 91% shows effective 90;
 *   4. C4: Recheck now on a copilot remote workflow of a fixture hub (a sync client of this run): queued with
 *      the resume payload (step_keys) and claimed by the fixture; its still-waiting answer updates the wait's
 *      harness and effective threshold. A hub that does not advertise workflow.quota_recheck gets 409 and no
 *      command. A manually paused copilot workflow shows paused, the recheck keeps it paused, and no run
 *      command is queued;
 *   5. C5: an older hub's quota_wait (no harness, no effective_threshold) is accepted, reads without an error,
 *      and its harness and effective threshold are unknown (null) with no guessed value; its runner and
 *      threshold show. The same through a plan snapshot, and the workflow list still answers;
 *   6. C6: a wait stored in the pre-milestone shape (the fields of contract row S6 only) reads back unchanged
 *      on the workflow detail, on the workflow list and on the Target detail, with only the two K3 fields
 *      null;
 *   7. R1: the hub's settings are back to their values from before the run (when QA changed them);
 *   8. cleanup of the QA- records (remote workflows, Targets) after the run, and again before the run for the
 *      records of earlier runs. Only names that start with QA- are touched.
 *
 * Limits, said in the results too: the server shows the values the hub reports, so the wait events of C1–C6
 * are the fixture's reports (as the hub sends them, through /ingest and the sync API); the hub's own gate that
 * computes them runs on the real hub in the milestone 3 and 5 scripts. The hub's settings are read back in
 * each case that sets them, so a case cannot pass on a setting the hub did not take.
 *
 * Output: `PASS C<n>.<k> <title>` or `FAIL C<n>.<k> <title>: <reason>` per check, then
 * `QA SUMMARY planned=<n> passed=<n> failed=<m>`. A check that did not run counts as failed. The details,
 * every secret masked, go to api-results.json next to this file. Exit code 0 only when failed=0; 1 otherwise;
 * 2 when it refuses to run.
 *
 * Plain Node >= 24, built-ins only.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");
/** The purge-only mode writes its own file, so the results of the case run are kept. */
const PURGE_RESULTS_FILE = path.join(SCRIPT_DIR, "api-purge-results.json");

// --- Guards: the throwaway stack, or nothing -------------------------------------------

function refuse(message) {
	process.stderr.write(`api-cases.mjs: refusing to run: ${message}\n`);
	process.exit(2);
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
/** The live hub and broker: never used by QA, whatever the environment says. */
const LIVE_PORTS = new Set(["8893", "8890"]);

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

const SERVER = localOrigin("QA_BASE_URL", required("QA_BASE_URL"), "8990");
const HUB = localOrigin("QA_HUB_URL", required("QA_HUB_URL"), "8993");
const QA_HOME = path.resolve(required("QA_HOME"));
if (!QA_HOME.startsWith("/tmp/")) refuse(`QA_HOME must be under /tmp (got ${QA_HOME})`);
const HUB_HOME = path.join(QA_HOME, "target");
const HUB_CONFIG = path.resolve(required("QA_HUB_CONFIG"));
if (HUB_CONFIG !== path.join(HUB_HOME, "config.json")) refuse(`QA_HUB_CONFIG must be ${path.join(HUB_HOME, "config.json")}`);
if (Number(process.versions.node.split(".")[0]) < 24) refuse(`Node 24 or later is needed (this is ${process.version})`);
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

// --- Constants -------------------------------------------------------------------------

/** The seeded QA admin and ingest token of the throwaway server (the same seed as the milestone 3 and 5 runs). */
const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = "qa-admin-8990";
const INGEST_TOKEN = "qa-ingest-8990";
const HUB_ADMIN_TOKEN = HUB_CONFIG_JSON.adminToken;

/**
 * The throwaway server's database file, for the purge of the ingested QA- data (QA_SERVER_DB, optional). Without it
 * the purge is skipped and the results say so. It must be a file under /tmp: this stack's own database.
 */
const SERVER_DB = (() => {
	const raw = process.env.QA_SERVER_DB;
	if (raw === undefined || raw.trim() === "") return null;
	const file = path.resolve(raw.trim());
	if (!file.startsWith("/tmp/")) refuse(`QA_SERVER_DB must be under /tmp (got ${file})`);
	if (!fs.existsSync(file) || !fs.statSync(file).isFile()) refuse(`QA_SERVER_DB does not exist: ${file}`);
	return file;
})();
/** QA_PURGE_ONLY=1: delete the QA- data left in the database and check it, without running the cases. */
const PURGE_ONLY = process.env.QA_PURGE_ONLY === "1";
/** QA_KEEP_DATA=1: a case run leaves its ingested data in place (for the browser pass); a purge removes it. */
const KEEP_DATA = process.env.QA_KEEP_DATA === "1";

/** Unique to this run: every QA- name carries it. */
const RUN_ID = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
const qa = (name) => `QA-${name}-${RUN_ID}`;
/** The instance the fixture reports come from: the reads of this run are the only ones that count it. */
const INSTANCE = `QA-usage-m6-${RUN_ID}`;

const REQUEST_TIMEOUT_MS = 20_000;
const WAIT_BUDGET_MS = 60_000;
const POLL_MS = 1_000;
const REPLY_TEXT = "Reply exactly QA-OK. Do not use any tool.";
const RECHECK = "workflow.quota_recheck";
const RUN_TYPES = new Set(["workflow.start", "workflow.resume", "workflow.restart"]);
/** The commands a fixture hub advertises: with the recheck (C4) and, for the refusal, a hub without it. */
const FIXTURE_COMMANDS = ["workflow.create", "step.add", "workflow.start", "workflow.pause", "workflow.resume", "workflow.delete", RECHECK];
const FIXTURE_COMMANDS_WITHOUT_RECHECK = FIXTURE_COMMANDS.filter((c) => c !== RECHECK);
const HARNESSES = ["claude", "codex", "copilot"];
/** The contract row S6 fields (the dashboard's camelCase wait), and the two K3 fields the milestone adds. */
const S6_KEYS = ["blockingWindows", "checks", "lastCheckAt", "model", "nextCheckAt", "operation", "pausedByOperator", "reason", "runner", "since", "stepId", "thresholdPercent"];
const K3_KEYS = ["effectiveThreshold", "harness"];
/** The window each harness reports in these fixtures, with the kind the hub names. */
const WINDOW = {
	claude: { kind: "five_hour", scope: "account" },
	codex: { kind: "weekly", scope: "account" },
	copilot: { kind: "premium_requests", scope: "account" },
};
/** A reset time a month ahead, in the future: a real reset time. */
const RESET_AT = () => new Date(Date.now() + 20 * 24 * 3600_000).toISOString();

// --- Checks ----------------------------------------------------------------------------

/** Every check, in order. A check is PASS or FAIL; one that does not run is FAIL too. */
const CHECKS = [
	["C1.1", "claude wait: its harness is claude and its effective threshold is 90 (the default), on the workflow"],
	["C1.2", "codex wait: its harness is codex and its effective threshold is 90 (the default), on the workflow"],
	["C1.3", "copilot wait: its harness is copilot and its effective threshold is 90 (the default), on the workflow"],
	["C1.4", "no secret appears in any answer the wait reads gave"],
	["C2.1", "copilot wait created at the default 90: harness copilot, effective threshold 90"],
	["C2.2", "after the hub's copilot threshold is set to 80 and the next sync reports the wait: effective threshold 80, the old 90 is gone"],
	["C3.1", "claude override 85: a claude wait at 86% shows effective threshold 85"],
	["C3.2", "codex inherits the global 90: a codex wait at 91% shows effective threshold 90"],
	["C4.1", "Recheck now on a copilot remote wait: queued with the resume payload, claimed by the hub, and its still-waiting answer updates harness and effective threshold"],
	["C4.2", "a hub that does not advertise workflow.quota_recheck: the recheck is refused with 409 capability_unsupported and nothing is queued"],
	["C4.3", "a manually paused copilot workflow: paused, the recheck keeps it paused, and no run command is queued"],
	["C5.1", "older hub's wait (no harness, no effective threshold): accepted, harness and effective threshold unknown (null), runner and threshold shown"],
	["C5.2", "older hub's plan snapshot wait: the same unknown values; the workflow list answers and carries the wait"],
	["C6.1", "a wait stored in the pre-milestone shape reads back on the workflow detail with every field unchanged and the two K3 fields null"],
	["C6.2", "the same stored wait reads unchanged on the workflow list and on the Target detail"],
	["R1", "the throwaway hub's settings are back to their values from before the run (when QA changed them)"],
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
	/** The hub's settings: the baseline before the run, what QA set, and the values after the restore. */
	hubSettings: { baseline: null, set: [], restored: null, after: null },
	created: [],
	linking: { hub: null },
	cleanup: { before: null, after: null },
	notes: [
		"The wait events of C1–C6 are the fixture's reports, as the hub sends them (through /ingest and the sync API): the server shows the values the hub reports. No Claude, Codex or Copilot account is read, and no agent run is started.",
		"C4 uses a fixture hub (a sync client of this run): it claims the recheck, acks it as the hub does, and reports the paused wait. Nothing is launched.",
	],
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
const hub = (method, route, body) => request(HUB, method, route, { bearer: HUB_ADMIN_TOKEN, body });
const syncClient = (token, method, route, body) => request(SERVER, method, route, { bearer: token, body });

/** The hub's reports, as /ingest takes them (the QA ingest token, the QA instance). */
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

/**
 * A wait of `harness` as the hub reports it (contract row S1, snake_case, with the K3 fields): a window over the
 * threshold. `over` replaces fields; `k3: false` drops the K3 fields, as a hub that predates them sends it.
 */
function harnessWait(harness, { k3 = true, usedPercent = 96, threshold = 90, ...over } = {}) {
	const kind = WINDOW[harness].kind;
	return {
		state: "waiting",
		outcome: null,
		runner: harness,
		model: `${harness}-qa-model`,
		step_id: "QA-step",
		operation: { kind: "agent", phase: "exec", manual: false, branch: null },
		reason: `${kind} ${usedPercent}% used`,
		threshold_percent: threshold,
		blocking_windows: [{ kind, scope: WINDOW[harness].scope, used_percent: usedPercent, resets_at: RESET_AT() }],
		since: iso(-120),
		next_check_at: iso(600),
		last_check_at: iso(-60),
		checks: 1,
		paused_by_operator: false,
		...(k3 ? { harness, effective_threshold: threshold } : {}),
		...over,
	};
}

/** The dashboard's quotaWait for a wait the hub sent (contract row S6, camelCase), with the K3 fields. */
function viewOf(d) {
	return {
		runner: d.runner,
		model: d.model,
		stepId: d.step_id,
		operation: { ...d.operation },
		reason: d.reason,
		thresholdPercent: d.threshold_percent,
		harness: d.harness ?? null,
		effectiveThreshold: d.effective_threshold ?? null,
		blockingWindows: d.blocking_windows.map((w) => ({ kind: w.kind, scope: w.scope, usedPercent: w.used_percent, resetsAt: w.resets_at })),
		since: d.since,
		nextCheckAt: d.next_check_at,
		lastCheckAt: d.last_check_at,
		checks: d.checks,
		pausedByOperator: d.paused_by_operator,
	};
}

/** The pre-milestone shape of a wait: the S6 fields, as a hub that predates K3 stored it. */
const preMilestoneWait = (harness, over = {}) => harnessWait(harness, { k3: false, ...over });

const planData = (status, quotaWait) => ({ name: "QA plan", status, status_manual: false, recovery_model: null, steps: [], quota_wait: quotaWait });

async function serverWorkflow(workflowId) {
	const res = await server("GET", `/api/workflows/${encodeURIComponent(workflowId)}`);
	return res.status === 200 ? (res.json?.workflow ?? null) : null;
}

async function remoteDetail(remoteId) {
	const res = await server("GET", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}`);
	return res.status === 200 ? res.json : null;
}

/** The workflow list (one page, up to 200) as the server answers it: the row of `workflowId`, or null. */
async function listedWorkflow(workflowId) {
	const res = await server("GET", "/api/workflows?limit=200");
	expect(res.status === 200 && Array.isArray(res.json?.workflows), `GET /api/workflows: HTTP ${res.status}`);
	return res.json.workflows.find((w) => w.workflowId === workflowId) ?? null;
}

/** A secret in an answer is a failed check: the token and password values, and any sync token shape. */
function assertNoSecret(label, value) {
	const text = JSON.stringify(value ?? null);
	for (const secret of secrets) expect(!text.includes(secret), `${label}: a secret appears in the answer`);
	expect(!/sync_[0-9a-f]{16,}/i.test(text), `${label}: a sync token appears in the answer`);
}

// --- Hub settings (the throwaway hub's own API) ------------------------------------------

/** The hub's settings view (GET /api/settings/quota), with the admin token. */
async function hubSettingsView() {
	const res = await hub("GET", "/api/settings/quota");
	expect(res.status === 200 && res.json?.harnesses, `the throwaway hub did not answer its settings: HTTP ${res.status}`);
	return res.json;
}

/** A PUT of the hub's settings (the K3 partial shape). QA records what it changed, to restore it. */
async function setHubSettings(body, label) {
	const res = await hub("PUT", "/api/settings/quota", body);
	expect(res.status === 200 && res.json?.harnesses, `${label}: the hub refused the setting: HTTP ${res.status} ${JSON.stringify(res.json)}`);
	results.hubSettings.set.push({ label, body });
	return res.json;
}

/** The settings view as the restore body: every field, with null (inherit) where the hub had no override. */
function restoreBody(view) {
	return {
		enabled: view.enabled,
		threshold: view.threshold,
		harnesses: Object.fromEntries(HARNESSES.map((h) => [h, { enabled: view.harnesses[h].enabled, threshold: view.harnesses[h].threshold }])),
	};
}

/** The part of a settings view that QA can change: the global switch and threshold, and each harness's own two. */
const settingsKey = (view) => ({
	enabled: view.enabled,
	threshold: view.threshold,
	harnesses: Object.fromEntries(HARNESSES.map((h) => [h, { enabled: view.harnesses[h].enabled, threshold: view.harnesses[h].threshold }])),
});

// --- Setup: the server session, the throwaway hub probed --------------------------------

async function signIn() {
	const res = await request(SERVER, "POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
	expect(res.status === 200, `sign in as ${ADMIN_EMAIL}: HTTP ${res.status}`);
	expect(!res.json?.selectOrg, "the server asked to pick an organisation (a single-org QA server was expected)");
	const pair = res.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
	expect(pair, "no target_auth session cookie in the sign-in answer");
	addSecret(pair.slice("target_auth=".length));
	session = pair;
}

/** The throwaway hub answers with its admin token: the linked hub is up and is the QA one. The baseline is kept for R1. */
async function probeHub() {
	const view = await hubSettingsView();
	results.linking.hub = { url: HUB, settingsStatus: 200 };
	results.hubSettings.baseline = settingsKey(view);
}

// --- Fixture hub: a sync client of this run ---------------------------------------------

const state = {
	/** Every fixture client this run registered: cleanup acks their deletes. */
	clients: [],
	/** The wait rows of C1 and C5 the secret check reads back. */
	seen: [],
};

/** Registers a fixture sync client (a hub stand-in) with the commands it advertises. */
async function registerClient(name, commands = FIXTURE_COMMANDS) {
	const res = await request(SERVER, "POST", "/api/sync/register", { body: { name: qa(name), capabilities: { commands } } });
	expect(res.status === 201 && res.json?.client_token, `register the fixture client ${name}: HTTP ${res.status}`);
	addSecret(res.json.client_token);
	results.created.push({ what: "sync client (fixture)", name: qa(name), id: res.json.client_id });
	const client = { id: res.json.client_id, token: res.json.client_token, name: qa(name) };
	state.clients.push(client);
	return client;
}

async function claim(client, limit = 50) {
	const res = await syncClient(client.token, "GET", `/api/sync/commands?limit=${limit}`);
	expect(res.status === 200, `claim the commands of ${client.name}: HTTP ${res.status}`);
	return res.json?.commands ?? [];
}

async function ackCommand(client, commandId, body) {
	const res = await syncClient(client.token, "POST", `/api/sync/commands/${encodeURIComponent(commandId)}/ack`, body);
	expect(res.status === 200, `ack ${commandId}: HTTP ${res.status} ${JSON.stringify(res.json)}`);
	return res.json;
}

/**
 * Claims the fixture's commands one at a time until one matches, and returns it: the caller acks it. Every
 * claimed command that does not match is acked "applied" here, as the hub does, so a stray command never
 * blocks the queue. The server hands a remote's next command only after the previous one is acked.
 */
async function claimUntil(client, predicate) {
	for (let round = 0; round < 50; round += 1) {
		const [command] = await claim(client, 1);
		if (!command) return null;
		if (predicate(command)) return command;
		await ackCommand(client, command.id, { status: "applied" });
	}
	return null;
}

/**
 * A remote workflow of the fixture hub, linked to the hub's workflow id: the fixture claims the queued
 * commands and acks them, and acks the create with the local id, as the hub does. It keeps going until the
 * create is acked with the local id and the remote has no pending command left.
 */
async function linkRemote(client, label, localId) {
	const created = await server("POST", "/api/sync/remote-workflows", {
		client_id: client.id,
		name: qa(label),
		agent: "copilot",
		steps: [{ description: REPLY_TEXT, use_subagent: false }],
	});
	expect(created.status === 201 && created.json?.remote_workflow?.id, `create ${label}: HTTP ${created.status} ${JSON.stringify(created.json)}`);
	const remoteId = created.json.remote_workflow.id;
	results.created.push({ what: "remote workflow (fixture)", name: qa(label), id: remoteId, clientId: client.id });
	const linked = await waitFor(async () => {
		for (const command of await claim(client)) {
			const body = command.type === "workflow.create" && command.remote_id === remoteId ? { status: "applied", local_id: localId, remote_id: remoteId } : { status: "applied" };
			await ackCommand(client, command.id, body);
		}
		const detail = await remoteDetail(remoteId);
		const acked = detail?.remote_workflow?.local_id === localId;
		return acked && (detail.pending_commands ?? []).length === 0 ? detail : null;
	}, WAIT_BUDGET_MS);
	expect(linked, `${label}: the create was not acked with its local id, or a command of the remote is still pending, within ${WAIT_BUDGET_MS / 1000} s`);
	const stepKey = linked.steps?.[0]?.step_key;
	expect(stepKey, `${label}: the step is not on the server`);
	return { remoteId, stepKey };
}

// --- Cleanup: QA- records only -----------------------------------------------------------

const isQa = (name) => typeof name === "string" && name.startsWith("QA-");

/**
 * Deletes the QA- records: the remote workflows (their fixture client acks its delete), and the Targets named
 * QA- on the server (a target.removed report) and on the throwaway hub (best effort).
 */
async function cleanup(when) {
	const report = { when, remotes: [], targets: [], hubTargets: [] };
	const listed = await server("GET", "/api/sync/remote-workflows");
	for (const remote of (listed.json?.remote_workflows ?? []).filter((r) => isQa(r.name))) {
		const del = await server("DELETE", `/api/sync/remote-workflows/${encodeURIComponent(remote.id)}`);
		const own = state.clients.find((c) => c.id === remote.client_id);
		let removed = null;
		if (own && del.status < 300) {
			removed = await waitFor(async () => {
				for (const command of await claim(own)) await ackCommand(own, command.id, { status: "applied" });
				return (await server("GET", `/api/sync/remote-workflows/${encodeURIComponent(remote.id)}`)).status === 404 ? true : null;
			}, WAIT_BUDGET_MS);
		}
		report.remotes.push({ name: remote.name, delete: del.status, removed: Boolean(removed), ownClient: Boolean(own) });
	}
	const targets = await server("GET", "/api/targets");
	for (const target of (targets.json?.targets ?? []).filter((t) => isQa(t.name))) {
		// A Target belongs to the instance that reported it: a removal from another instance is refused. The purge below
		// deletes the Target's own rows whichever instance reported them, so a refusal is recorded and is not fatal.
		try {
			await ingest([{ id: `${RUN_ID}-target-removed-${target.targetId}`, kind: "target.removed", created_at: iso(), data: { target_id: target.targetId } }]);
			report.targets.push({ name: target.name, removed: true });
		} catch (err) {
			report.targets.push({ name: target.name, removed: false, reason: String(err?.message ?? err) });
		}
	}
	const hubTargets = await hub("GET", "/api/targets");
	for (const target of hubTargets.status === 200 ? (hubTargets.json?.targets ?? []).filter((t) => isQa(t.name)) : []) {
		const id = target.id ?? target.targetId;
		const del = await hub("DELETE", `/api/targets/${encodeURIComponent(id)}`);
		report.hubTargets.push({ name: target.name, delete: del.status });
	}
	if (hubTargets.status !== 200) report.hubTargets.push({ listed: false, status: hubTargets.status });
	// The ingested data (workflows, events, instances, fixture clients) has no delete route in the server: the purge
	// removes its QA- rows from the throwaway database. Before a run it clears the earlier runs' rows; after a run it
	// is skipped when QA_KEEP_DATA=1 (the browser pass reads that data), and a purge-only run removes it.
	if (when === "before" || when === "purge" || (when === "after" && !KEEP_DATA)) report.ingested = purgeIngestedData();
	else report.ingested = { skipped: true, reason: "kept for the browser pass (QA_KEEP_DATA=1)" };
	return report;
}

/** The QA- rows of the throwaway database: a QA- instance, workflow or Target, and the data of the QA- clients. */
const QA_EVENT_WHERE = "(instance_id LIKE 'QA-%' OR workflow_id LIKE 'QA-%' OR workflow_id LIKE '%-wf-c4%' OR json_extract(data, '$.target_id') LIKE 'QA-%')";
const QA_CLIENTS = "(SELECT id FROM clients WHERE name LIKE 'QA-%')";
const QA_REMOTES = `(SELECT id FROM remote_workflows WHERE name LIKE 'QA-%' OR client_id IN ${QA_CLIENTS})`;
/** The purge, in dependency order: the rows that point at QA- clients and remotes go first. */
const PURGE_STATEMENTS = [
	["commands", `DELETE FROM commands WHERE client_id IN ${QA_CLIENTS} OR remote_id IN ${QA_REMOTES}`],
	["sync_events", `DELETE FROM sync_events WHERE client_id IN ${QA_CLIENTS}`],
	["remote_workflow_steps", `DELETE FROM remote_workflow_steps WHERE remote_id IN ${QA_REMOTES}`],
	["remote_workflows", `DELETE FROM remote_workflows WHERE id IN ${QA_REMOTES}`],
	["clients", "DELETE FROM clients WHERE name LIKE 'QA-%'"],
	["events", `DELETE FROM events WHERE ${QA_EVENT_WHERE}`],
	["instances", "DELETE FROM instances WHERE instance_id LIKE 'QA-%'"],
];

/** Deletes the QA- rows of the throwaway database, in one transaction. Skipped without QA_SERVER_DB. */
function purgeIngestedData() {
	if (!SERVER_DB) return { skipped: true, reason: "QA_SERVER_DB is not set: the ingested QA- data was not purged" };
	const db = new DatabaseSync(SERVER_DB);
	const deleted = {};
	try {
		db.exec("BEGIN IMMEDIATE");
		for (const [table, sql] of PURGE_STATEMENTS) deleted[table] = Number(db.prepare(sql).run().changes);
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	} finally {
		db.close();
	}
	return { skipped: false, deleted };
}

/** The QA- rows still in the throwaway database (0 everywhere after a purge), or null without QA_SERVER_DB. */
function leftoverQaRows() {
	if (!SERVER_DB) return null;
	const db = new DatabaseSync(SERVER_DB);
	try {
		const count = (sql) => Number(db.prepare(sql).get().n);
		return {
			events: count(`SELECT COUNT(*) AS n FROM events WHERE ${QA_EVENT_WHERE}`),
			instances: count("SELECT COUNT(*) AS n FROM instances WHERE instance_id LIKE 'QA-%'"),
			clients: count("SELECT COUNT(*) AS n FROM clients WHERE name LIKE 'QA-%'"),
			remoteWorkflows: count(`SELECT COUNT(*) AS n FROM remote_workflows WHERE id IN ${QA_REMOTES}`),
		};
	} finally {
		db.close();
	}
}

// --- Cases: the harness and the effective threshold ------------------------------------

/** A workflow of the server with its wait: the events that start it, then the wait event `wait`. */
async function startWaiting(workflowId, name, wait, at = -30) {
	await ingest([
		ev("workflow.created", workflowId, { name }, at - 10),
		ev("workflow.status_changed", workflowId, { from: null, to: "quota_wait" }, at - 5),
		ev("workflow.quota_wait", workflowId, wait, at),
	]);
	return waitFor(async () => {
		const row = await serverWorkflow(workflowId);
		return row?.status === "quota_wait" && row.quotaWait ? row : null;
	}, 30_000);
}

async function caseC1() {
	for (const [id, harness] of [["C1.1", "claude"], ["C1.2", "codex"], ["C1.3", "copilot"]]) {
		await check(id, async () => {
			const WF = qa(`WF-C1-${harness}`);
			const wait = harnessWait(harness, { usedPercent: 96, threshold: 90 });
			const row = await startWaiting(WF, qa(`C1-${harness}`), wait);
			expect(row, `the ${harness} wait is not shown as waiting`);
			expect(row.quotaWait.harness === harness, `harness is ${row.quotaWait.harness}, expected ${harness}`);
			expect(row.quotaWait.effectiveThreshold === 90, `effective threshold is ${row.quotaWait.effectiveThreshold}, expected 90`);
			expect(row.quotaWait.thresholdPercent === 90, `threshold is ${row.quotaWait.thresholdPercent}, expected 90`);
			expectDeep(row.quotaWait, viewOf(wait), "the whole wait against the one the hub sent");
			state.seen.push(row);
			return `harness ${harness}; effective threshold 90; threshold 90; runner ${wait.runner}`;
		});
	}
	await check("C1.4", async () => {
		for (const [index, row] of state.seen.entries()) assertNoSecret(`wait read ${index + 1}`, row);
		return `${state.seen.length} wait answers checked: no secret`;
	});
}

async function caseC2() {
	const WF = qa("WF-C2-copilot");
	await check("C2.1", async () => {
		const wait = harnessWait("copilot", { usedPercent: 96, threshold: 90 });
		const row = await startWaiting(WF, qa("C2-copilot"), wait);
		expect(row, "the copilot wait is not shown as waiting");
		expect(row.quotaWait.harness === "copilot", `harness is ${row.quotaWait.harness}`);
		expect(row.quotaWait.effectiveThreshold === 90, `effective threshold is ${row.quotaWait.effectiveThreshold}, expected 90`);
		return "harness copilot; effective threshold 90 at the default";
	});
	await check("C2.2", async () => {
		// The hub's copilot threshold becomes 80: the usage (96%) is still over it. The hub must take it.
		await setHubSettings({ harnesses: { copilot: { threshold: 80 } } }, "copilot threshold 80");
		const view = await hubSettingsView();
		expect(view.harnesses.copilot.effectiveThreshold === 80, `the hub's copilot effective threshold is ${view.harnesses.copilot.effectiveThreshold}, expected 80`);
		// The next sync reports the wait as the hub now checks it: effective threshold 80, one more check.
		const updated = harnessWait("copilot", { usedPercent: 96, threshold: 80, checks: 2, last_check_at: iso(-5) });
		await ingest([ev("workflow.quota_wait", WF, updated, -4)]);
		const row = await waitFor(async () => {
			const w = await serverWorkflow(WF);
			return w?.quotaWait?.effectiveThreshold === 80 ? w : null;
		}, 30_000);
		expect(row, "the server still shows the old effective threshold after the sync");
		expect(row.quotaWait.thresholdPercent === 80, `threshold is ${row.quotaWait.thresholdPercent}, expected 80`);
		expect(row.quotaWait.harness === "copilot", `harness is ${row.quotaWait.harness}`);
		expectDeep(row.quotaWait, viewOf(updated), "the wait after the sync against the one the hub sent");
		state.seen.push(row);
		return "hub copilot threshold 80 (checked on the hub); the server shows effective 80 and checks 2";
	});
}

async function caseC3() {
	await check("C3.1", async () => {
		// The global default 90; claude overrides it to 85; codex inherits (no override of its own).
		await setHubSettings({ threshold: 90, harnesses: { claude: { threshold: 85 }, codex: { threshold: null } } }, "global 90, claude 85, codex inherits");
		const view = await hubSettingsView();
		expect(view.harnesses.claude.effectiveThreshold === 85, `the hub's claude effective threshold is ${view.harnesses.claude.effectiveThreshold}, expected 85`);
		expect(view.harnesses.claude.source === "override", `the hub's claude source is ${view.harnesses.claude.source}, expected override`);
		const WF = qa("WF-C3-claude");
		const wait = harnessWait("claude", { usedPercent: 86, threshold: 85 });
		const row = await startWaiting(WF, qa("C3-claude"), wait);
		expect(row, "the claude wait is not shown as waiting");
		expect(row.quotaWait.effectiveThreshold === 85, `effective threshold is ${row.quotaWait.effectiveThreshold}, expected 85`);
		expect(row.quotaWait.blockingWindows[0].usedPercent === 86, `usage is ${row.quotaWait.blockingWindows[0].usedPercent}, expected 86`);
		expect(row.quotaWait.harness === "claude", `harness is ${row.quotaWait.harness}`);
		state.seen.push(row);
		return "claude override 85 (checked on the hub): a claude wait at 86% shows effective 85";
	});
	await check("C3.2", async () => {
		const view = await hubSettingsView();
		expect(view.harnesses.codex.effectiveThreshold === 90, `the hub's codex effective threshold is ${view.harnesses.codex.effectiveThreshold}, expected the inherited 90`);
		const WF = qa("WF-C3-codex");
		const wait = harnessWait("codex", { usedPercent: 91, threshold: 90 });
		const row = await startWaiting(WF, qa("C3-codex"), wait);
		expect(row, "the codex wait is not shown as waiting");
		expect(row.quotaWait.effectiveThreshold === 90, `effective threshold is ${row.quotaWait.effectiveThreshold}, expected the inherited 90`);
		expect(row.quotaWait.harness === "codex", `harness is ${row.quotaWait.harness}`);
		state.seen.push(row);
		return "codex inherits 90 (checked on the hub): a codex wait at 91% shows effective 90";
	});
}

async function caseC4() {
	const client = await registerClient("client-C4");
	const localId = `${RUN_ID}-wf-c4`;
	const { remoteId, stepKey } = await linkRemote(client, "C4-copilot", localId);
	const wait = harnessWait("copilot", { usedPercent: 96, threshold: 90 });
	await ingest([
		ev("workflow.created", localId, { name: qa("C4-copilot") }, -40),
		ev("workflow.status_changed", localId, { from: null, to: "quota_wait" }, -35),
		ev("workflow.quota_wait", localId, wait, -30),
	]);
	const shown = await waitFor(async () => (await remoteDetail(remoteId))?.remote_workflow?.quotaWait ?? null, WAIT_BUDGET_MS);
	expect(shown, "the copilot wait does not show on the remote workflow");

	await check("C4.1", async () => {
		const sent = await server("POST", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}/commands`, { type: RECHECK, payload: { step_keys: [stepKey] } });
		expect(sent.status === 201 && sent.json?.command?.status === "pending", `recheck: HTTP ${sent.status} ${JSON.stringify(sent.json)}`);
		expectDeep(sent.json.command.payload, { step_keys: [stepKey] }, "the queued recheck's payload (the resume shape, no harness field)");
		const commandId = sent.json.command.id;
		const claimed = await claimUntil(client, (c) => c.id === commandId);
		expect(claimed, "the fixture hub was not sent the recheck");
		// The hub answers still waiting, with its wait as it stands: copilot, effective 90, one more check.
		const still = harnessWait("copilot", { usedPercent: 96, threshold: 90, checks: 2, last_check_at: iso(-5) });
		await ackCommand(client, commandId, { status: "applied", result: { resumed: false, quota_wait: still } });
		const acked = await waitFor(async () => {
			const cmd = (await remoteDetail(remoteId))?.recent_commands?.find((c) => c.id === commandId);
			return cmd?.status === "acked" ? cmd : null;
		}, WAIT_BUDGET_MS);
		expect(acked, "the recheck was not acked on the server");
		expect(acked.result?.resumed === false, `resumed is ${JSON.stringify(acked.result?.resumed)}`);
		const detail = await remoteDetail(remoteId);
		const wait2 = detail?.remote_workflow?.quotaWait;
		expect(wait2?.harness === "copilot", `after the answer the harness is ${wait2?.harness}, expected copilot`);
		expect(wait2?.effectiveThreshold === 90, `after the answer the effective threshold is ${wait2?.effectiveThreshold}, expected 90`);
		expect(wait2?.checks === 2, `after the answer the checks are ${wait2?.checks}, expected 2`);
		const runs = [...(detail?.pending_commands ?? []), ...(detail?.recent_commands ?? [])].filter((c) => RUN_TYPES.has(c.type));
		expect(runs.length === 0, `a run command was queued for the remote: ${runs.map((c) => c.type).join(", ")}`);
		assertNoSecret("the recheck answers", detail);
		return "queued with step_keys; claimed by the hub; answered still waiting: harness copilot, effective 90, checks 2";
	});

	await check("C4.2", async () => {
		const refusing = await registerClient("client-C4-no-recheck", FIXTURE_COMMANDS_WITHOUT_RECHECK);
		const { remoteId: otherId } = await linkRemote(refusing, "C4-no-recheck", `${RUN_ID}-wf-c4-no-recheck`);
		const refused = await server("POST", `/api/sync/remote-workflows/${encodeURIComponent(otherId)}/commands`, { type: RECHECK, payload: {} });
		expect(refused.status === 409, `recheck to a hub without it: HTTP ${refused.status}, expected 409`);
		expect(refused.json?.error === "capability_unsupported", `error is ${refused.json?.error}, expected capability_unsupported`);
		expectDeep(refused.json?.required, { command: RECHECK }, "the required command");
		const detail = await remoteDetail(otherId);
		const queued = [...(detail?.pending_commands ?? []), ...(detail?.recent_commands ?? [])].filter((c) => c.type === RECHECK);
		expect(queued.length === 0, `${queued.length} recheck command(s) were queued for the refusing hub`);
		return "409 capability_unsupported; nothing queued for the hub without workflow.quota_recheck";
	});

	await check("C4.3", async () => {
		const pausedId = `${RUN_ID}-wf-c4-paused`;
		const { remoteId: pausedRemote, stepKey: pausedStep } = await linkRemote(client, "C4-paused", pausedId);
		const pausedWait = harnessWait("copilot", { usedPercent: 96, threshold: 90, paused_by_operator: true });
		await ingest([
			ev("workflow.created", pausedId, { name: qa("C4-paused") }, -40),
			ev("workflow.status_changed", pausedId, { from: null, to: "quota_wait" }, -35),
			ev("workflow.quota_wait", pausedId, pausedWait, -30),
		]);
		const before = await waitFor(async () => {
			const r = (await remoteDetail(pausedRemote))?.remote_workflow;
			return r?.status === "paused" ? r : null;
		}, WAIT_BUDGET_MS);
		expect(before, "the paused copilot workflow does not read paused on the remote");
		expect(before.quotaWait?.pausedByOperator === true, "the wait does not carry paused_by_operator");

		const sent = await server("POST", `/api/sync/remote-workflows/${encodeURIComponent(pausedRemote)}/commands`, { type: RECHECK, payload: { step_keys: [pausedStep] } });
		expect(sent.status === 201, `recheck of the paused workflow: HTTP ${sent.status} ${JSON.stringify(sent.json)}`);
		const commandId = sent.json.command.id;
		expect(await claimUntil(client, (c) => c.id === commandId), "the fixture hub was not sent the recheck");
		// The hub does not bypass a manual pause: its answer keeps the wait paused.
		const still = harnessWait("copilot", { usedPercent: 96, threshold: 90, paused_by_operator: true, checks: 2, last_check_at: iso(-5) });
		await ackCommand(client, commandId, { status: "applied", result: { resumed: false, quota_wait: still } });
		const acked = await waitFor(async () => {
			const cmd = (await remoteDetail(pausedRemote))?.recent_commands?.find((c) => c.id === commandId);
			return cmd?.status === "acked" ? cmd : null;
		}, WAIT_BUDGET_MS);
		expect(acked, "the paused workflow's recheck was not acked");
		const after = (await remoteDetail(pausedRemote))?.remote_workflow;
		expect(after?.status === "paused", `after the recheck the status is ${after?.status}, expected paused`);
		expect(after?.quotaWait?.pausedByOperator === true, "after the recheck the wait is not paused");
		const detail = await remoteDetail(pausedRemote);
		const runs = [...(detail?.pending_commands ?? []), ...(detail?.recent_commands ?? [])].filter((c) => RUN_TYPES.has(c.type));
		expect(runs.length === 0, `a run command was queued for the paused workflow: ${runs.map((c) => c.type).join(", ")}`);
		return "paused before and after the recheck; no run command queued";
	});
}

async function caseC5() {
	const WF_EVENT = qa("WF-C5-older-event");
	const oldWait = preMilestoneWait("claude", { reason: "five_hour 95% used", usedPercent: 95, threshold: 90 });
	await check("C5.1", async () => {
		// An older hub sends the wait without its K3 fields: the server accepts it and reads it without them.
		const row = await startWaiting(WF_EVENT, qa("C5-older-event"), oldWait);
		expect(row, "the older hub's wait is not shown as waiting");
		expect(row.quotaWait.harness === null, `harness is ${JSON.stringify(row.quotaWait.harness)}, expected null (unknown)`);
		expect(row.quotaWait.effectiveThreshold === null, `effective threshold is ${JSON.stringify(row.quotaWait.effectiveThreshold)}, expected null (unknown)`);
		expect(row.quotaWait.thresholdPercent === 90, `threshold is ${row.quotaWait.thresholdPercent}, expected the 90 the hub sent`);
		expect(row.quotaWait.runner === "claude", `runner is ${row.quotaWait.runner}, expected claude`);
		expectDeep(row.quotaWait, { ...viewOf(oldWait), harness: null, effectiveThreshold: null }, "the wait against the older hub's payload");
		state.seen.push(row);
		return "accepted; harness and effective threshold null; runner claude and threshold 90 shown";
	});

	const WF_PLAN = qa("WF-C5-older-plan");
	await check("C5.2", async () => {
		const planWait = preMilestoneWait("codex", { reason: "weekly 93% used", usedPercent: 93, threshold: 90 });
		await ingest([ev("workflow.plan", WF_PLAN, planData("quota_wait", planWait), -30)]);
		const row = await waitFor(async () => {
			const w = await serverWorkflow(WF_PLAN);
			return w?.status === "quota_wait" && w.quotaWait ? w : null;
		}, 30_000);
		expect(row, "the older hub's plan wait is not shown");
		expect(row.quotaWait.harness === null && row.quotaWait.effectiveThreshold === null, `the plan's harness and effective threshold are ${JSON.stringify(row.quotaWait.harness)} / ${JSON.stringify(row.quotaWait.effectiveThreshold)}, expected null / null`);
		expect(row.quotaWait.runner === "codex" && row.quotaWait.thresholdPercent === 90, "the plan's runner or threshold is not shown");
		const listed = await listedWorkflow(WF_EVENT);
		expect(listed, "the workflow list does not carry the older hub's workflow");
		expect(listed.status === "quota_wait" && listed.quotaWait?.harness === null, "the workflow list does not show the wait as unknown");
		state.seen.push(row);
		return "a plan with an older hub's wait: harness and effective null; the list answers and carries the wait";
	});
}

async function caseC6() {
	const WF = qa("WF-C6-stored");
	const TARGET = qa("T-C6");
	const M = `${RUN_ID}-m6-wait`;
	const stored = preMilestoneWait("copilot", { checks: 3, last_check_at: iso(-30), reason: "premium_requests 96% used" });
	const storedView = viewOf(stored);

	await check("C6.1", async () => {
		const row = await startWaiting(WF, qa("C6-stored"), stored);
		expect(row, "the stored wait is not shown as waiting");
		const q = row.quotaWait;
		// Every pre-milestone field is the one the hub stored; the two K3 fields are the only new ones, and unknown.
		const { harness, effectiveThreshold, ...pre } = q;
		const { harness: _storedHarness, effectiveThreshold: _storedEffective, ...storedPre } = storedView;
		expectDeep(pre, storedPre, "the pre-milestone fields of the stored wait");
		expect(harness === null && effectiveThreshold === null, `K3 fields are ${JSON.stringify(harness)} / ${JSON.stringify(effectiveThreshold)}, expected null / null`);
		expectDeep(Object.keys(q).sort(), [...S6_KEYS, ...K3_KEYS].sort(), "the keys of the stored wait on the detail");
		state.seen.push(row);
		return "every pre-milestone field unchanged; harness and effective threshold null";
	});

	await check("C6.2", async () => {
		await ingest([
			{
				id: `${RUN_ID}-target-c6`,
				kind: "target.snapshot",
				created_at: iso(-20),
				data: {
					target_id: TARGET,
					name: qa("T-C6"),
					status: "active",
					planner_paused: false,
					goal: "QA goal",
					done_criteria: "QA done",
					planner_workflow_id: null,
					release_tag_pattern: "qa-v0.N.0",
					updated_at: iso(),
					milestones: [{ milestone_id: M, position: 1, title: "QA-M1 stored wait", status: "running", created_by: "operator", workflow_ids: [WF] }],
				},
			},
		]);
		const detail = await waitFor(async () => {
			const res = await server("GET", `/api/targets/${encodeURIComponent(TARGET)}`);
			return res.status === 200 ? res.json : null;
		}, 30_000);
		expect(detail, "the QA Target is not on the server");
		const milestone = (detail.target?.milestones ?? []).find((m) => m.milestoneId === M);
		expect(milestone, "the Target's milestone is missing");
		const inTarget = (milestone.workflows ?? []).find((w) => w.workflowId === WF);
		expect(inTarget, "the Target's milestone does not carry the workflow");
		const detailWait = (await serverWorkflow(WF))?.quotaWait;
		expect(detailWait, "the workflow detail carries no wait");
		expectDeep(inTarget.quotaWait, detailWait, "the wait in the Target detail against the workflow detail");
		const listed = await listedWorkflow(WF);
		expect(listed, "the workflow list does not carry the stored workflow");
		expectDeep(listed.quotaWait, detailWait, "the wait in the workflow list against the workflow detail");
		assertNoSecret("the stored wait reads", { detailWait, listed, inTarget });
		return "the workflow detail, the workflow list and the Target detail show the same stored wait, with the K3 fields null";
	});
}

// --- Restore: the hub's settings are put back as they were -----------------------------

/** R1: the hub's settings are restored to the baseline, and checked after the restore. */
async function restoreHubSettings() {
	if (results.hubSettings.set.length === 0) {
		results.hubSettings.restored = true;
		return { restored: true, changed: false };
	}
	const baseline = results.hubSettings.baseline;
	expect(baseline, "no baseline of the hub's settings was kept");
	const restore = await hub("PUT", "/api/settings/quota", restoreBody(baseline));
	expect(restore.status === 200, `the restore PUT was refused: HTTP ${restore.status} ${JSON.stringify(restore.json)}`);
	const after = settingsKey(await hubSettingsView());
	results.hubSettings.after = after;
	const same = isDeepStrictEqual(after, baseline);
	results.hubSettings.restored = same;
	return { restored: same, changed: true, baseline, after };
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

async function main() {
	try {
		await signIn();
		say(`signed in to ${SERVER} as ${ADMIN_EMAIL}`);
		await probeHub();
		say(`the throwaway hub answers at ${HUB}`);
		try {
			results.cleanup.before = await cleanup("before");
		} catch (err) {
			results.notes.push(`cleanup before the run stopped: ${err?.message ?? String(err)}`);
			say(`NOTE cleanup before the run stopped: ${err?.message ?? String(err)}`);
		}
		await runCase("C1", caseC1);
		await runCase("C2", caseC2);
		await runCase("C3", caseC3);
		await runCase("C4", caseC4);
		await runCase("C5", caseC5);
		await runCase("C6", caseC6);
	} catch (err) {
		results.notes.push(`run stopped: ${err?.message ?? String(err)}`);
		say(`NOTE run stopped: ${err?.message ?? String(err)}`);
	} finally {
		try {
			const restored = await restoreHubSettings();
			if (results.hubSettings.baseline === null) say("hub settings not read: the throwaway hub was never reached");
			else say(`hub settings ${restored.changed ? "restored" : "not changed by this run"}: ${restored.restored ? "as before" : "DIFFERENT from before"}`);
		} catch (err) {
			results.hubSettings.restored = false;
			results.notes.push(`restore of the hub's settings stopped: ${err?.message ?? String(err)}`);
			say(`NOTE restore of the hub's settings stopped: ${err?.message ?? String(err)}`);
		}
		await check("R1", async () => {
			expect(results.hubSettings.baseline !== null, "the throwaway hub was never reached, so its settings were neither read nor restored");
			expect(results.hubSettings.restored === true, "the hub's settings are not back to their values from before the run");
			return results.hubSettings.set.length === 0 ? "QA changed no hub setting" : `the hub's settings are back to their values from before the run (${results.hubSettings.set.length} change(s) restored)`;
		});
		try {
			results.cleanup.after = await cleanup("after");
		} catch (err) {
			results.notes.push(`cleanup stopped: ${err?.message ?? String(err)}`);
			say(`NOTE cleanup stopped: ${err?.message ?? String(err)}`);
		}
		results.notes.push(
			results.cleanup.after?.ingested?.skipped === false
				? "the ingested QA- data (workflows, events, instances, fixture clients) was purged from the throwaway database (QA_SERVER_DB)"
				: "the ingested QA- data was kept (QA_KEEP_DATA=1, for the browser pass) or not purged: a purge-only run (QA_PURGE_ONLY=1) removes it",
		);
	}
	const passed = results.checks.filter((c) => c.ok === true).length;
	const failed = results.checks.length - passed;
	results.summary = { planned: results.checks.length, passed, failed };
	results.finishedAt = new Date().toISOString();
	writeResults();
	say(`QA SUMMARY planned=${results.checks.length} passed=${passed} failed=${failed}`);
	process.exitCode = failed === 0 ? 0 : 1;
}

// --- Purge-only mode: the QA- data removed, and checked --------------------------------------

/** The server's read cache lives 60 s and is not invalidated by a write made outside it: wait past it before a count. */
const READ_CACHE_WAIT_MS = 65_000;

/**
 * QA_PURGE_ONLY=1: removes the QA- rows of the throwaway database (workflows and their events, instances, fixture
 * clients, remotes), and the QA- Targets through the API, then checks that none is left: the database counts, and
 * the workflow list through the API after the read cache has expired. No case runs. Writes api-purge-results.json.
 */
async function purgeOnly() {
	const out = { mode: "purge-only", runId: RUN_ID, startedAt: new Date().toISOString(), server: SERVER, serverDb: SERVER_DB, before: null, cleanup: null, after: null, apiQaWorkflows: null, finishedAt: null, ok: false, notes: [] };
	const save = () => {
		try {
			fs.writeFileSync(PURGE_RESULTS_FILE, `${JSON.stringify(maskDeep(out), null, 2)}\n`);
		} catch (err) {
			process.stderr.write(`could not write ${PURGE_RESULTS_FILE}: ${String(err)}\n`);
		}
	};
	try {
		if (!SERVER_DB) refuse("QA_PURGE_ONLY needs QA_SERVER_DB: the throwaway database to purge");
		await signIn();
		out.before = leftoverQaRows();
		say(`QA- rows before the purge: ${JSON.stringify(out.before)}`);
		out.cleanup = await cleanup("purge");
		say(`purged: ${JSON.stringify(out.cleanup.ingested?.deleted ?? out.cleanup.ingested)}`);
		await sleep(READ_CACHE_WAIT_MS);
		out.after = leftoverQaRows();
		const listed = await server("GET", "/api/workflows?limit=200");
		expect(listed.status === 200 && Array.isArray(listed.json?.workflows), `GET /api/workflows: HTTP ${listed.status}`);
		out.apiQaWorkflows = listed.json.workflows.filter((w) => isQa(w.name) || isQa(w.workflowId)).length;
		out.ok = Object.values(out.after).every((n) => n === 0) && out.apiQaWorkflows === 0;
	} catch (err) {
		out.notes.push(`purge stopped: ${err?.message ?? String(err)}`);
		say(`NOTE purge stopped: ${err?.message ?? String(err)}`);
	}
	out.finishedAt = new Date().toISOString();
	save();
	const left = out.after ?? {};
	say(`QA PURGE remaining events=${left.events ?? "?"} instances=${left.instances ?? "?"} clients=${left.clients ?? "?"} remoteWorkflows=${left.remoteWorkflows ?? "?"} apiQaWorkflows=${out.apiQaWorkflows ?? "?"} ok=${out.ok}`);
	process.exitCode = out.ok ? 0 : 1;
}

await (PURGE_ONLY ? purgeOnly() : main());
