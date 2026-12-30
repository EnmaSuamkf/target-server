#!/usr/bin/env node
/**
 * Change of agent, workflow 2/2 (target-server): the API QA cases C1–C6 of the program "Change agent". The server
 * under test is checked against a real hub, which this script starts from ../target (branch feat/change-agent) and
 * links to the server (its report to /ingest and its remote sync). Each case checks what the server answers and
 * stores, and what the hub did. The browser cases C7 and C8 are not in this script: `--seed` prepares their data and
 * `--clean` removes it.
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 QA_ADMIN_PASSWORD=… QA_INGEST_TOKEN=… QA_SERVER_DB=/tmp/…/target-server.db \
 *   node QA/change-agent/api-cases.mjs [--cases C1,C3] [--seed | --clean]
 *
 * Environment (all required; a missing one refuses with exit 2, before anything starts):
 *   QA_BASE_URL       the throwaway server: http://127.0.0.1:<port> or http://localhost:<port>, a port that is not 8893
 *                     or 8890. Production hosts, https and the live ports are refused.
 *   QA_ADMIN_PASSWORD the throwaway server's QA admin password (never printed or written)
 *   QA_INGEST_TOKEN   the throwaway server's ingest token: the hub and the seeded events report with it
 *   QA_SERVER_DB      the throwaway server's database file, under /tmp: the run purges its own rows from it
 *
 * Guards, checked before the first request:
 *   - the origin above, over http on loopback only; the ports 8893 and 8890 (the live hub and broker) never;
 *   - QA_SERVER_DB is a file under /tmp (its real path too);
 *   - ../target is a checkout of feat/change-agent with node_modules installed; otherwise it stops with
 *     "contract gap: ..." (exit 1). Nothing in ../target is written: the hub runs from its tree, with its state
 *     elsewhere;
 *   - the server must answer on its origin before the hub starts; otherwise it refuses (exit 2).
 * The hub it starts: its own config.json and .env, its AWB_HOME (a hooks.json with a free port of its own, never the
 * live broker's), TARGET_HOME and AWB_HOME under a temporary folder /tmp/target-change-agent-<run>, HOME set to a folder
 * of that same run (the real HOME is never written), a free loopback port, and its PID. It is stopped by its PID after
 * the cases, and also when a case or the script fails. No step of a workflow is run: the cases create workflows,
 * change their agents and read the answers; no agent is started (the hub only probes `--version` of an agent it is
 * asked to use).
 *
 * The cases (each checks the server and the hub):
 *   C1  a real change: a hub workflow goes from claude to codex through the hub's API. The server's list and detail say
 *       codex; the activity has exactly one workflow.agent_changed, with the six fields of contract A2, and the
 *       workflow.updated with the new agent came before it. A change the hub refuses (a runner it does not know, the
 *       current one) reports nothing. A second workflow, with two steps pending and a model and an effort in the change,
 *       reports the first of them as step_id and step_number.
 *   C2  a remote workflow: created from the server with claude, changed on the hub to codex: the server's answers for
 *       remote workflows say codex. Another one that did not change keeps claude, and one the hub has not reported
 *       keeps the agent it was created with.
 *   C3  no way back: after the change, late usage.snapshots (one taken before the change, one after it) and late step
 *       events of the claude conversation arrive, and a batch is repeated:
 *       the agent is still codex; each conversation has the cost of its own agent; the filter by claude and the filter
 *       by codex both find the workflow.
 *   C4  estimates: a completed workflow with two agents in its main conversation is left out of the estimate; one with a
 *       single agent, one whose agent changed before anything ran, and one with a standalone step on another agent are
 *       counted (each is sent alone, and the sample sizes of the estimate for codex and for claude are read after it).
 *   C5  recovery agent: set, changed and cleared on the hub, the API answer follows, with the id and with null; a
 *       workflow whose hub never sent the key has no recoveryAgent in the answer. The hub's workflow.created,
 *       workflow.updated and workflow.plan all carry the key.
 *   C6  upgrade and older hubs: a database written by the code of main opens with this code, on a copy: its workflows,
 *       details, remote workflows, estimates and agent filters are the answers of main's code on the same database (the
 *       two differences are checked as such: the codex filter that finds the workflow with a standalone codex step, and
 *       the `agent` each usage session now carries); the fixture's golden answers agree; the same events of an older hub
 *       give the same on both; a remote workflow that was in the database follows its hub's change; and malformed
 *       workflow.agent_changed payloads are stored and break no answer.
 *
 * Options:
 *   --cases C1,C3   runs only those cases (the hub is still started and linked)
 *   --seed          prepares the data of C7 and C8 on the server (the events, a remote workflow, the prices), keeps it,
 *                   and prints its ids; no hub, no case
 *   --clean         removes every QA- row of the database (the seeded data and any left by a run); no hub, no case
 *                   (--seed and --clean only print: they leave api-results.json as the last run wrote it)
 *   --help          this text
 *
 * Output: one line per case, `PASS C<n> <title>` or `FAIL C<n> <title>: <reason>`, a line about the cleanup, and the last
 * line `QA SUMMARY planned=<n> passed=<n> failed=<n>`. The details, with every secret masked, go to api-results.json
 * next to this file. Exit 0 only when failed=0 and the cleanup left nothing behind; 1 otherwise; 2 when it refuses.
 *
 * Plain Node >= 24, built-ins only. It waits for the hub's sync tick (10 s by default), so a full run takes about half a
 * minute on a quiet machine.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(SCRIPT_DIR, "..", "..");
const HUB_REPO = path.resolve(REPO_DIR, "..", "target");
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");
const HUB_BRANCH = "feat/change-agent";
const ADMIN_EMAIL = "admin@admin.com";
const LIVE_PORTS = new Set(["8893", "8890"]);
const PLANNED_CASES = ["C1", "C2", "C3", "C4", "C5", "C6"];

const CASE_TITLES = {
	C1: "a real change: the hub's workflow goes claude → codex; the server's answers and the activity say so; a refused change reports nothing",
	C2: "a remote workflow changed on its hub is codex on the server's remote answers; the unchanged and the unreported keep their agents",
	C3: "a late usage.snapshot and a late step event of the claude conversation change nothing: codex, each conversation at its own price, both filters find it",
	C4: "the estimate leaves out the two-agent workflow, and counts the single-agent, the changed-before-anything-ran and the standalone-step ones",
	C5: "recoveryAgent follows the hub's set, change and clear (id, then null); a workflow whose hub never sent the key has none",
	C6: "a database written by main opens with this code and answers as main's code does; malformed workflow.agent_changed payloads break nothing",
};

// --- Refusals: before anything runs --------------------------------------------------------

function refuse(message) {
	process.stderr.write(`api-cases.mjs: refusing to run: ${message}\n`);
	process.exit(2);
}

const HELP = `usage: node QA/change-agent/api-cases.mjs [--cases C1,C3] [--seed | --clean]

Required environment: QA_BASE_URL (loopback, not 8893 or 8890), QA_ADMIN_PASSWORD, QA_INGEST_TOKEN, QA_SERVER_DB (under /tmp).
Cases: ${PLANNED_CASES.join(", ")}. --seed prepares the data of C7 and C8; --clean removes every QA- row.
Results: QA/change-agent/api-results.json (secrets masked). Exit 0 only when everything passed and the cleanup left nothing.
`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
	process.stdout.write(HELP);
	process.exit(0);
}

if (Number(process.versions.node.split(".")[0]) < 24) refuse(`Node 24 or later is needed (this is ${process.version})`);

const argv = process.argv.slice(2);
const MODE = argv.includes("--clean") ? "clean" : argv.includes("--seed") ? "seed" : "run";
if (argv.includes("--clean") && argv.includes("--seed")) refuse("--seed and --clean cannot be given together");
let CASE_FILTER = null;
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === "--seed" || arg === "--clean") continue;
	if (arg === "--cases" || arg.startsWith("--cases=")) {
		const raw = arg === "--cases" ? argv[++i] : arg.slice("--cases=".length);
		if (!raw) refuse("--cases needs a list, for example --cases C1,C3");
		const wanted = raw.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean);
		const unknown = wanted.filter((c) => !PLANNED_CASES.includes(c));
		if (unknown.length > 0) refuse(`unknown case(s) ${unknown.join(", ")} (cases are ${PLANNED_CASES.join(", ")})`);
		CASE_FILTER = PLANNED_CASES.filter((c) => wanted.includes(c));
		continue;
	}
	refuse(`unknown argument ${arg} (see --help)`);
}
if (MODE !== "run" && CASE_FILTER) refuse("--cases only applies to a run");

function required(name) {
	const value = process.env[name];
	if (value === undefined || value.trim() === "") refuse(`${name} is not set: the throwaway server's environment is required`);
	return value.trim();
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
function serverOrigin(value) {
	const url = URL.canParse(value) ? new URL(value) : null;
	if (!url) refuse("QA_BASE_URL is not a URL");
	if (url.protocol !== "http:") refuse(`QA_BASE_URL must be http on loopback (got ${url.protocol}//${url.host})`);
	if (!LOCAL_HOSTS.has(url.hostname)) refuse(`QA_BASE_URL must be 127.0.0.1 or localhost (got ${url.hostname}): production is never used`);
	if (!url.port) refuse("QA_BASE_URL must name its port (the throwaway server's)");
	if (LIVE_PORTS.has(url.port)) refuse(`QA_BASE_URL uses port ${url.port}, the live hub or broker: never used by QA`);
	return url.origin;
}

const SERVER = serverOrigin(required("QA_BASE_URL"));
const ADMIN_PASSWORD = required("QA_ADMIN_PASSWORD");
const INGEST_TOKEN = required("QA_INGEST_TOKEN");
const SERVER_DB = (() => {
	const file = path.resolve(required("QA_SERVER_DB"));
	if (!file.startsWith("/tmp/")) refuse(`QA_SERVER_DB must be under /tmp (got ${file})`);
	if (!fs.existsSync(file) || !fs.statSync(file).isFile()) refuse(`QA_SERVER_DB does not exist: ${file}`);
	if (!fs.realpathSync(file).startsWith("/tmp/")) refuse(`QA_SERVER_DB is a link out of /tmp: ${file}`);
	return file;
})();

// The hub's source tree: a checkout of the branch, with its dependencies, or a contract gap.
function hubTreeProblem() {
	const branch = (() => {
		try {
			return require_git(["branch", "--show-current"]);
		} catch {
			return null;
		}
	})();
	if (branch === null) return `${HUB_REPO} is not a git checkout`;
	if (branch !== HUB_BRANCH) return `${HUB_REPO} is on branch ${branch}, not ${HUB_BRANCH}`;
	if (!fs.existsSync(path.join(HUB_REPO, "node_modules"))) return `${HUB_REPO}/node_modules is missing (install the hub's dependencies)`;
	if (!fs.existsSync(path.join(HUB_REPO, "hub", "daemon.ts"))) return `${HUB_REPO}/hub/daemon.ts is missing`;
	return null;
}
function require_git(args) {
	return execFileSync("git", ["-C", HUB_REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

// --- Constants and bookkeeping ----------------------------------------------------------------

const RUN_ID = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
const qa = (name) => `QA-${name}-${RUN_ID}`;
const INSTANCE = `QA-change-agent-${RUN_ID}`;
const SEED_INSTANCE = "QA-seed-change-agent";
const MODEL = `QA-model-${RUN_ID}`;
const SEED_MODEL = "QA-seed-model";
const REQUEST_TIMEOUT_MS = 20_000;
const HUB_WAIT_MS = 60_000;
const CASE_WAIT_MS = 60_000;
const POLL_MS = 1_000;
/** The longest wait for the server's sign-in limit; a longer one refuses. */
const SIGN_IN_WAIT_S = 300;
/** How often the script's hub reports: the shortest interval a hub accepts. */
const REPORT_INTERVAL_MS = 1_000;
const T0 = Date.now() - 3_600_000;
const at = (seconds) => new Date(T0 + seconds * 1000).toISOString();

const ROOT = fs.mkdtempSync("/tmp/target-change-agent-");
/** Removes the run's temporary folder (the hub and the copies are stopped first, by their PIDs). */
function removeRoot() {
	try {
		fs.rmSync(ROOT, { recursive: true, force: true });
	} catch {
		// Already gone, or a file that is still open: the exit handler stops the children.
	}
}
const HUB_HOME = path.join(ROOT, "target");
const AWB_HOME = path.join(ROOT, "awb");
const HOME = path.join(ROOT, "home");
const WORK = path.join(ROOT, "work");
const SERVER_COPIES = path.join(ROOT, "copies");
const LOG_DIR = path.join(ROOT, "logs");
for (const dir of [HUB_HOME, AWB_HOME, HOME, WORK, SERVER_COPIES, LOG_DIR]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const secrets = new Set([ADMIN_PASSWORD, INGEST_TOKEN]);
const addSecret = (value) => {
	if (typeof value === "string" && value.length >= 8) secrets.add(value);
};
const SECRET_KEY = /secret|token|password|authorization|cookie|credential/i;
function maskText(text) {
	let out = String(text);
	for (const value of secrets) out = out.split(value).join("***");
	// The results are committed in a public repository: no path of the machine that ran them.
	out = out.split(path.dirname(REPO_DIR)).join("..").split(os.homedir()).join("~");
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

const results = {
	run: RUN_ID,
	mode: MODE,
	startedAt: new Date().toISOString(),
	server: SERVER,
	hub: { source: "../target", branch: null, commit: null, started: false, port: null },
	cases: [],
	created: [],
	cleanup: null,
	notes: [],
};

// Child processes this run started: each one is stopped by its PID.
const CHILDREN = [];
function stopChild(child, label) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	const pid = child.pid;
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Already gone.
			}
		}, 8_000);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			clearTimeout(timer);
			resolve();
		}
		results.notes.push(`${label} (pid ${pid}) stopped`);
	});
}
process.on("exit", () => {
	for (const child of CHILDREN) {
		if (child.exitCode === null && child.signalCode === null) {
			try {
				process.kill(child.pid, "SIGKILL");
			} catch {
				// Gone already.
			}
		}
	}
});

// --- Small helpers ----------------------------------------------------------------------------

class CaseFailed extends Error {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
	return { status: res.status, json, setCookie: res.headers.getSetCookie?.() ?? [], retryAfter: Number(res.headers.get("retry-after")) || 0 };
}

/** Polls `fn` until it returns a truthy value; throws the `what` message on timeout. */
async function waitUntil(fn, ms, what) {
	const until = Date.now() + ms;
	let last = null;
	while (Date.now() < until) {
		try {
			last = await fn();
			if (last) return last;
		} catch {
			// Retry until the time is up.
		}
		await sleep(POLL_MS);
	}
	throw new CaseFailed(`${what} (no answer within ${Math.round(ms / 1000)} s)`);
}

/** A check that fails the case with `label` when false, and goes on otherwise. */
function check(rec, condition, label) {
	if (condition) rec.checks.push(label);
	else rec.failures.push(label);
	return Boolean(condition);
}
/** A check the rest of the case depends on: a failure stops the case. */
function need(rec, condition, label) {
	if (!check(rec, condition, label)) throw new CaseFailed(label);
}

// --- The server (the throwaway one under test) --------------------------------------------------

let COOKIE = null;
const srv = (method, route, body) => request(SERVER, method, route, { body, cookie: COOKIE });

async function signIn() {
	const login = () => request(SERVER, "POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
	let res = await login();
	if (res.status === 429 && res.retryAfter > 0 && res.retryAfter <= SIGN_IN_WAIT_S) {
		// Several runs in a row reach the server's sign-in limit: wait what it asks, once.
		say(`sign-in limit of the server reached: waiting the ${res.retryAfter} s it asks`);
		await sleep((res.retryAfter + 1) * 1000);
		res = await login();
	}
	if (res.status !== 200) throw new Error(`sign in to the server as the QA admin: HTTP ${res.status}`);
	const pair = res.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
	if (!pair) throw new Error("no session cookie in the sign-in answer");
	addSecret(pair.slice("target_auth=".length));
	return pair;
}

async function ingest(events, instanceId = INSTANCE) {
	const res = await request(SERVER, "POST", "/ingest", {
		body: { batch_id: randomBytes(8).toString("hex"), instance_id: instanceId, version: "0.9.0", schema_version: 1, sent_at: at(0), user: { display_name: "QA" }, events },
		bearer: INGEST_TOKEN,
	});
	if (res.status !== 200) throw new Error(`ingest: HTTP ${res.status} ${JSON.stringify(res.json)}`);
	return res.json;
}
const ev = (kind, workflowId, data, t = 0, sessionId = null) => ({
	id: randomBytes(12).toString("hex"),
	kind,
	workflow_id: workflowId,
	session_id: sessionId,
	created_at: at(t),
	data,
});
/** A usage snapshot of one conversation: `millions` output tokens (priced by the QA rules below). */
const usage = (agent, millions, extra = {}) => ({ agent, model: MODEL, input_tokens: 0, output_tokens: Math.round(millions * 1_000_000), cache_read: 0, cache_creation: 0, cost_usd: null, ...extra });

/** One workflow of the list, found by `match` on any page (the list is paged, at most 200 a page, newest first). */
async function listAll(query, match) {
	let offset = 0;
	for (let pages = 0; pages < 50; pages++) {
		const res = await srv("GET", `/api/workflows?limit=200&offset=${offset}${query ? `&${query}` : ""}`);
		const workflows = res.json?.workflows ?? [];
		const hit = workflows.find(match);
		if (hit) return hit;
		offset += workflows.length;
		if (workflows.length === 0 || offset >= (res.json?.total ?? 0)) break;
	}
	return null;
}
const listedRow = (id) => listAll("", (w) => w.workflowId === id);
async function detailOf(id) {
	const res = await srv("GET", `/api/workflows/${encodeURIComponent(id)}`);
	return res.status === 200 ? res.json : null;
}
async function eventsOf(id, kind = null) {
	const res = await srv("GET", `/api/events?workflow=${encodeURIComponent(id)}&limit=200${kind ? `&kind=${encodeURIComponent(kind)}` : ""}`);
	return res.json?.events ?? [];
}
async function remoteOf(id) {
	const res = await srv("GET", `/api/sync/remote-workflows/${encodeURIComponent(id)}`);
	return res.status === 200 ? res.json?.remote_workflow ?? null : null;
}
async function remoteRows() {
	const res = await srv("GET", "/api/sync/remote-workflows");
	return res.json?.remote_workflows ?? [];
}

/** The QA prices: one rate per agent for MODEL (output tokens: claude $1, codex $2 per million). */
async function createPrices(model) {
	const ids = [];
	for (const [agent, outputPerMtok] of [["claude", 1], ["codex", 2]]) {
		const res = await srv("POST", "/api/settings/pricing", { agent, model, inputPerMtok: 0, outputPerMtok });
		if (res.status !== 201) throw new Error(`create the QA price for ${agent}: HTTP ${res.status}`);
		ids.push(res.json.rule.id);
	}
	return ids;
}

/** The estimate's sample size for an agent: the number of completed history workflows it uses. */
async function sampleSize(agent) {
	const res = await srv("GET", `/api/pricing/estimate?agent=${encodeURIComponent(agent)}`);
	if (res.status !== 200) throw new Error(`the estimate for ${agent}: HTTP ${res.status}`);
	return res.json?.sampleSize ?? 0;
}

// --- The hub (the one this script starts) -----------------------------------------------------

let HUB = null;
let HUB_CHILD = null;
let HUB_ADMIN_TOKEN = null;
let HUB_CLIENT = null;
const hub = (method, route, body) => request(HUB, method, route, { body, bearer: HUB_ADMIN_TOKEN });

function freePort() {
	return new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.unref();
		probe.on("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});
}
async function freePortNotLive(exclude = new Set()) {
	for (;;) {
		const port = String(await freePort());
		if (!LIVE_PORTS.has(port) && !exclude.has(port)) return Number(port);
	}
}

function envFile(values) {
	return `${Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n")}\n`;
}

async function startHub() {
	const hubPort = await freePortNotLive(new Set([String(new URL(SERVER).port)]));
	const awbPort = await freePortNotLive(new Set([String(hubPort), String(new URL(SERVER).port)]));
	HUB_ADMIN_TOKEN = randomBytes(24).toString("hex");
	addSecret(HUB_ADMIN_TOKEN);
	fs.writeFileSync(path.join(HUB_HOME, "config.json"), JSON.stringify({ host: "127.0.0.1", port: hubPort, adminToken: HUB_ADMIN_TOKEN }), { mode: 0o600 });
	fs.writeFileSync(path.join(AWB_HOME, "hooks.json"), JSON.stringify({ host: "127.0.0.1", port: awbPort, maxBodyBytes: 1024 * 1024, publicBaseUrl: null, hooks: {} }), { mode: 0o600 });
	HUB = `http://127.0.0.1:${hubPort}`;
	results.hub.port = hubPort;

	// The hub's sync client of this run: registered on the server, its token in the hub's .env (read at its start). So
	// is the report interval: the hub sets its report timer once, when it starts, from this value.
	const reg = await srv("POST", "/api/sync/register", { name: qa("hub") });
	if (reg.status !== 201 || !reg.json?.client_token) throw new Error(`register the hub's sync client: HTTP ${reg.status}`);
	addSecret(reg.json.client_token);
	HUB_CLIENT = { id: reg.json.client_id, name: qa("hub") };
	results.created.push({ what: "sync client (hub link)", id: HUB_CLIENT.id });
	fs.writeFileSync(path.join(HUB_HOME, ".env"), envFile({ TARGET_SYNC_URL: SERVER, TARGET_SYNC_TOKEN: reg.json.client_token, TARGET_REPORT_INTERVAL_MS: REPORT_INTERVAL_MS }), { mode: 0o600 });

	const log = fs.openSync(path.join(LOG_DIR, "hub.log"), "w", 0o600);
	const child = spawn(process.execPath, [path.join(HUB_REPO, "hub", "daemon.ts")], {
		cwd: HUB_REPO,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME, TARGET_HOME: HUB_HOME, AWB_HOME },
		stdio: ["ignore", log, log],
	});
	CHILDREN.push(child);
	HUB_CHILD = child;
	results.hub.started = true;
	await waitUntil(async () => (await request(HUB, "GET", "/health")).status === 200, 60_000, "the hub did not start");

	// The hub reports to the server's /ingest, and its remote sync is turned on.
	const report = await hub("PUT", "/api/settings/report", { enabled: true, url: `${SERVER}/ingest`, token: INGEST_TOKEN, intervalMs: REPORT_INTERVAL_MS });
	if (report.status !== 200) throw new Error(`the hub's report settings: HTTP ${report.status}`);
	const sync = await hub("PUT", "/api/settings/sync", { enabled: true });
	if (sync.status !== 200) throw new Error(`the hub's remote sync: HTTP ${sync.status}`);
	const since = new Date().toISOString();
	await waitUntil(async () => {
		const clients = (await srv("GET", "/api/sync/clients")).json?.clients ?? [];
		return clients.find((c) => c.id === HUB_CLIENT.id && (c.last_seen_at ?? "") > since && (c.capabilities?.commands ?? []).includes("workflow.create"));
	}, HUB_WAIT_MS, "the hub is not an online sync client that takes workflow.create");
}

// --- The cases -------------------------------------------------------------------------------

/** C1: the hub's own workflow, changed on the hub. */
async function caseC1(rec) {
	const dir = path.join(WORK, "c1");
	fs.mkdirSync(dir, { recursive: true });
	const created = await hub("POST", "/api/workflows", { name: qa("c1"), runner: "claude", workdir: dir, sandbox: "host" });
	need(rec, created.status === 200 && created.json?.workflow?.id, `the hub creates a claude workflow: HTTP ${created.status}`);
	const id = created.json.workflow.id;
	results.created.push({ what: "hub workflow (C1)", id });
	await waitUntil(async () => (await listedRow(id))?.agent === "claude", CASE_WAIT_MS, "the server does not list the hub's workflow as claude");

	// A refused change sends nothing: the workflow's events are the same after five more reports of the hub.
	const idsOf = async () => JSON.stringify((await eventsOf(id)).map((e) => e.id).sort());
	await sleep(3 * REPORT_INTERVAL_MS);
	const settled = await idsOf();
	const unknown = await hub("PATCH", `/api/workflows/${id}/agent`, { runner: "gemini" });
	check(rec, unknown.status === 400, `a runner the hub does not know is refused: HTTP ${unknown.status}`);
	const current = await hub("PATCH", `/api/workflows/${id}/agent`, { runner: "claude" });
	check(rec, current.status === 400, `the agent it already runs is refused: HTTP ${current.status}`);
	await sleep(5 * REPORT_INTERVAL_MS);
	check(rec, settled !== "[]" && (await idsOf()) === settled, `the refused changes report nothing: the same ${JSON.parse(settled).length} event(s) five reports later`);

	const changed = await hub("PATCH", `/api/workflows/${id}/agent`, { runner: "codex" });
	check(rec, changed.status === 200 && changed.json?.applied === true, `the change to codex is applied at rest: HTTP ${changed.status}, applied ${changed.json?.applied}`);
	await waitUntil(async () => (await listedRow(id))?.agent === "codex", CASE_WAIT_MS, "the server's list does not say codex");
	await waitUntil(async () => (await eventsOf(id, "workflow.agent_changed")).length > 0, CASE_WAIT_MS, "the server did not receive workflow.agent_changed");
	const detail = await detailOf(id);
	check(rec, detail?.workflow?.agent === "codex", `the server's detail says codex: ${JSON.stringify(detail?.workflow?.agent)}`);

	const all = await eventsOf(id);
	const changes = all.filter((e) => e.kind === "workflow.agent_changed");
	check(rec, changes.length === 1, `exactly one workflow.agent_changed in the activity: ${changes.length}`);
	const data = changes[0]?.data ?? {};
	const keys = Object.keys(data).sort();
	check(rec, JSON.stringify(keys) === JSON.stringify(["effort", "from", "model", "step_id", "step_number", "to"]), `its six fields and no agent key: ${keys.join(", ")}`);
	check(rec, data.from === "claude" && data.to === "codex", `from claude to codex: ${data.from} → ${data.to}`);
	check(rec, data.model === null && data.effort === null, "a null model and effort (the CLI default)");
	check(rec, data.step_id === null && data.step_number === null, "no step number: no step is pending");
	const updated = all.findIndex((e) => e.kind === "workflow.updated" && e.data?.agent === "codex");
	const changedAt = all.findIndex((e) => e.kind === "workflow.agent_changed");
	check(rec, updated >= 0 && changedAt >= 0 && updated > changedAt, "the workflow.updated with codex came before it (the activity lists newest first)");
	const updates = all.filter((e) => e.kind === "workflow.updated" && e.data?.agent === "codex");
	check(rec, updates.length === 1 && !JSON.stringify(all).includes("gemini"), `one workflow.updated names codex, and no event names the refused agent: ${updates.length}`);
	check(rec, (await listedRow(id))?.agent === "codex", "the list keeps codex");

	// The same change with two steps pending, a model and an effort: the event names the first step that will run.
	const steppedDir = path.join(WORK, "c1-steps");
	fs.mkdirSync(steppedDir, { recursive: true });
	const stepped = (await hub("POST", "/api/workflows", { name: qa("c1-steps"), runner: "claude", workdir: steppedDir, sandbox: "host" })).json?.workflow;
	need(rec, stepped?.id, "the hub creates the workflow with steps");
	results.created.push({ what: "hub workflow (C1, with steps)", id: stepped.id });
	const steps = [];
	for (const text of ["QA- the first step", "QA- the second step"]) {
		const res = await hub("POST", `/api/workflows/${stepped.id}/steps`, { description: text });
		need(rec, res.status === 200 && res.json?.step?.id, `the hub adds a step (never run): HTTP ${res.status}`);
		steps.push(res.json.step.id);
	}
	const runners = (await hub("GET", "/api/runners?models=1")).json?.runners ?? [];
	const model = runners.find((r) => r.id === "codex")?.models?.[0]?.id;
	need(rec, model, "the hub has an enabled codex model");
	const full = await hub("PATCH", `/api/workflows/${stepped.id}/agent`, { runner: "codex", model, effort: "low" });
	check(rec, full.status === 200 && full.json?.applied === true, `the change with a model and an effort is applied: HTTP ${full.status}`);
	const event = await waitUntil(async () => (await eventsOf(stepped.id, "workflow.agent_changed"))[0], CASE_WAIT_MS, "the server did not receive the second workflow.agent_changed");
	check(rec, JSON.stringify(event.data) === JSON.stringify({ from: "claude", to: "codex", model, effort: "low", step_id: steps[0], step_number: 1 }), `its data names the model, the effort and the first pending step: ${JSON.stringify(event.data)}`);
	check(rec, (await listedRow(stepped.id))?.agent === "codex" && (await detailOf(stepped.id))?.workflow?.agent === "codex", "the list and the detail say codex for it too");
}

/** C2: the remote workflows, created on the server and changed on the hub. */
async function caseC2(rec) {
	const create = async (clientId, name, agent) => {
		const res = await srv("POST", "/api/sync/remote-workflows", { client_id: clientId, name, agent });
		return res.status === 201 || res.status === 200 ? res.json?.remote_workflow ?? null : null;
	};
	// A client with no hub behind it: nothing ever takes its remote workflows, so the hub never reports them.
	const silentReg = await srv("POST", "/api/sync/register", { name: qa("silent-client") });
	need(rec, silentReg.status === 201 && silentReg.json?.client_id, `register a client with no hub behind it: HTTP ${silentReg.status}`);
	addSecret(silentReg.json.client_token);
	results.created.push({ what: "sync client (silent, C2)", id: silentReg.json.client_id });

	const changed = await create(HUB_CLIENT.id, qa("c2-changed"), "claude");
	need(rec, changed?.id, "the server creates the remote workflow to change");
	check(rec, changed.agent === "claude", `the remote workflow to change is created with claude: ${changed.agent}`);
	const kept = await create(HUB_CLIENT.id, qa("c2-kept"), "claude");
	need(rec, kept?.id, "the server creates the remote workflow that does not change");
	const silent = await create(silentReg.json.client_id, qa("c2-silent"), "free-code");
	need(rec, silent?.id, "the server creates the remote workflow of the client with no hub");
	results.created.push({ what: "remote workflows (C2)", ids: [changed.id, kept.id, silent.id] });
	check(rec, silent.agent === "free-code" && !silent.local_id, `the silent one is created with free-code and no local id: ${silent.agent}, ${silent.local_id ?? "none"}`);

	const localOf = (id) => waitUntil(async () => (await remoteOf(id))?.local_id, HUB_WAIT_MS, "the hub did not take the remote workflow (no local id)");
	const localChanged = await localOf(changed.id);
	const localKept = await localOf(kept.id);
	await waitUntil(async () => (await listedRow(localChanged))?.agent === "claude", CASE_WAIT_MS, "the hub's workflow to change is not listed as claude");
	check(rec, (await remoteOf(changed.id))?.agent === "claude", "the remote workflow to change starts as claude on the server");

	const changedAnswer = await hub("PATCH", `/api/workflows/${localChanged}/agent`, { runner: "codex" });
	check(rec, changedAnswer.status === 200 && changedAnswer.json?.applied === true, `the hub changes its workflow to codex: HTTP ${changedAnswer.status}`);

	await waitUntil(async () => (await remoteOf(changed.id))?.agent === "codex", CASE_WAIT_MS, "the server's remote answer does not say codex");
	const detail = await srv("GET", `/api/sync/remote-workflows/${changed.id}`);
	check(rec, detail.json?.remote_workflow?.agent === "codex", "the server's remote detail says codex too");
	const list = await remoteRows();
	check(rec, list.find((r) => r.id === changed.id)?.agent === "codex", "the remote list says codex");

	await waitUntil(async () => (await listedRow(localKept)) !== null, CASE_WAIT_MS, "the server has not received the unchanged workflow");
	check(rec, (await remoteOf(kept.id))?.agent === "claude", "the unchanged one keeps claude on the server");

	// The silent one, after the hub has taken the others: still no local id, its create still queued, its agent unchanged.
	const silentNow = await remoteOf(silent.id);
	check(rec, !silentNow?.local_id, `the silent one has reported nothing: no local id (${silentNow?.local_id ?? "none"})`);
	const silentDetail = await srv("GET", `/api/sync/remote-workflows/${silent.id}`);
	const queued = silentDetail.json?.pending_commands ?? [];
	check(rec, queued.length > 0, `its create is still queued, because nothing takes that client's commands (${queued.length} pending)`);
	const silentName = qa("c2-silent");
	check(rec, (await listAll("", (w) => w.name === silentName)) === null, "no workflow of the server carries its name: nothing reported it");
	check(rec, silentNow?.agent === "free-code", "the silent one keeps the agent it was created with: free-code");
}

/** C3: a late usage snapshot and a late step event of the claude conversation, after the change. */
async function caseC3(rec) {
	const wf = qa("c3");
	// The hub's first batch, then the late batch, then the first batch again (a retry: the same events).
	const first = [
		ev("workflow.created", wf, { name: "C3", agent: "claude", sandbox: "host" }, 0),
		ev("usage.snapshot", wf, usage("claude", 1), 10, qa("c3-claude")),
		ev("workflow.updated", wf, { name: "C3", agent: "codex", sandbox: "host" }, 20),
		ev("usage.snapshot", wf, usage("codex", 1), 30, qa("c3-codex")),
	];
	await ingest(first);
	await ingest([
		ev("usage.snapshot", wf, usage("claude", 1.5), 15, qa("c3-claude")),
		ev("step.done", wf, { step_id: qa("c3-step"), order_index: 0, agent: "claude", duration_ms: 1000 }, 16),
	]);
	await ingest(first);
	const row = await waitUntil(async () => {
		const r = await listedRow(wf);
		return r && r.costUsd !== null ? r : null;
	}, CASE_WAIT_MS, "the server did not take the workflow's usage");
	check(rec, row.agent === "codex", `the list says codex after the late events: ${row.agent}`);
	const detail = await detailOf(wf);
	check(rec, detail?.workflow?.agent === "codex", `the detail says codex after the late events: ${detail?.workflow?.agent}`);
	const cost = Object.fromEntries((detail?.usage?.sessions ?? []).map((s) => [s.sessionId, s.costUsd]));
	check(rec, cost[qa("c3-claude")] === 1.5, `the claude conversation is priced at its own agent's rate: ${cost[qa("c3-claude")]} (the late snapshot, claude $1/M)`);
	check(rec, cost[qa("c3-codex")] === 2, `the codex conversation is priced at codex's rate: ${cost[qa("c3-codex")]} (codex $2/M)`);
	check(rec, row.costUsd === 3.5, `the workflow's cost is the two conversations' sum: ${row.costUsd}`);
	// The claude conversation's last reports were also taken after the change: its judge and its last snapshot.
	await ingest([
		ev("usage.snapshot", wf, usage("claude", 1.75), 40, qa("c3-claude")),
		ev("step.output", wf, { step_id: qa("c3-step"), agent: "claude", output: "late" }, 41),
	]);
	await waitUntil(async () => (await listedRow(wf))?.costUsd === 3.75, CASE_WAIT_MS, "the snapshot taken after the change is not in the workflow's cost");
	const last = await detailOf(wf);
	check(rec, (await listedRow(wf))?.agent === "codex" && last?.workflow?.agent === "codex", `the list and the detail still say codex after a claude snapshot taken after the change: ${last?.workflow?.agent}`);
	const sessionOf = (id) => (last?.usage?.sessions ?? []).find((s) => s.sessionId === id);
	check(rec, sessionOf(qa("c3-claude"))?.agent === "claude" && sessionOf(qa("c3-claude"))?.costUsd === 1.75, "the claude conversation names claude and keeps its price ($1/M)");
	check(rec, sessionOf(qa("c3-codex"))?.agent === "codex" && sessionOf(qa("c3-codex"))?.costUsd === 2, "the codex conversation names codex and keeps its price ($2/M)");
	// The same agent everywhere: a Target that names the workflow as its planner shows the planner's agent.
	const target = qa("c3-target");
	await ingest([ev("target.snapshot", null, { target_id: target, name: "QA- target", status: "active", goal: "QA", done_criteria: "QA", planner_workflow_id: wf, milestones: [] }, 50)]);
	const planner = await waitUntil(async () => (await srv("GET", `/api/targets/${encodeURIComponent(target)}`)).json?.target?.planner, CASE_WAIT_MS, "the server does not show the Target's planner");
	check(rec, planner.workflowId === wf && planner.agent === "codex", `the Target whose planner it is shows codex too: ${planner.agent}`);
	const lateStep = await eventsOf(wf, "step.done");
	check(rec, lateStep.some((e) => e.data?.agent === "claude"), "the late step event of the claude conversation is stored");
	const byClaude = await listAll("agent=claude", (w) => w.workflowId === wf);
	const byCodex = await listAll("agent=codex", (w) => w.workflowId === wf);
	check(rec, byClaude !== null, "the filter by claude finds it");
	check(rec, byCodex !== null, "the filter by codex finds it");
	check(rec, (await listAll("agent=free-code", (w) => w.workflowId === wf)) === null, "the filter by an agent that did not work on it does not find it");
	const activityBy = async (agent) => ((await srv("GET", `/api/events?agent=${agent}&workflow=${encodeURIComponent(wf)}&limit=200`)).json?.events ?? []).length;
	const counts = { claude: await activityBy("claude"), codex: await activityBy("codex"), other: await activityBy("free-code") };
	check(rec, counts.claude > 0 && counts.claude === counts.codex && counts.other === 0, `the activity's filter finds its events by claude and by codex, and none by another agent: ${counts.claude}, ${counts.codex}, ${counts.other}`);
}

/** C4: the estimate's sample for each agent, before and after four completed workflows. */
async function caseC4(rec) {
	const completed = (wf, t) => ev("workflow.status_changed", wf, { from: "running", to: "completed", manual: false }, t);
	const single = qa("c4-single");
	const twoAgents = qa("c4-two-agents");
	const changedFirst = qa("c4-changed-first");
	const standaloneOther = qa("c4-standalone-other");
	const sizes = async () => ({ codex: await sampleSize("codex"), claude: await sampleSize("claude") });
	/** Sends one completed workflow and says how many workflows the two estimates gained with it. */
	const gained = async (id, events) => {
		const before = await sizes();
		await ingest(events);
		await waitUntil(async () => (await listedRow(id))?.status === "completed", CASE_WAIT_MS, `the server does not list ${id} as completed`);
		const after = await sizes();
		return `codex +${after.codex - before.codex}, claude +${after.claude - before.claude}`;
	};
	const singleGain = await gained(single, [
		ev("workflow.created", single, { name: "single", agent: "codex", sandbox: "host" }, 0),
		ev("usage.snapshot", single, usage("codex", 1), 10, qa("c4-s1")),
		completed(single, 20),
	]);
	check(rec, singleGain === "codex +1, claude +0", `a single agent counts, for its agent: ${singleGain}`);
	const twoGain = await gained(twoAgents, [
		ev("workflow.created", twoAgents, { name: "two", agent: "claude", sandbox: "host" }, 0),
		ev("usage.snapshot", twoAgents, usage("claude", 1), 10, qa("c4-s2a")),
		ev("workflow.updated", twoAgents, { name: "two", agent: "codex", sandbox: "host" }, 20),
		ev("usage.snapshot", twoAgents, usage("codex", 1), 30, qa("c4-s2b")),
		completed(twoAgents, 40),
	]);
	check(rec, twoGain === "codex +0, claude +0", `two agents in the main conversation count for neither: ${twoGain}`);
	const changedGain = await gained(changedFirst, [
		ev("workflow.created", changedFirst, { name: "changed first", agent: "claude", sandbox: "host" }, 0),
		ev("workflow.updated", changedFirst, { name: "changed first", agent: "codex", sandbox: "host" }, 5),
		ev("usage.snapshot", changedFirst, usage("codex", 1), 10, qa("c4-s3")),
		completed(changedFirst, 20),
	]);
	check(rec, changedGain === "codex +1, claude +0", `one whose agent changed before anything ran counts, for the agent that ran: ${changedGain}`);
	const standaloneGain = await gained(standaloneOther, [
		ev("workflow.created", standaloneOther, { name: "standalone", agent: "claude", sandbox: "host" }, 0),
		ev("usage.snapshot", standaloneOther, usage("claude", 1), 10, qa("c4-s4main")),
		ev("usage.snapshot", standaloneOther, usage("codex", 1, { standalone: true, step_id: qa("c4-step") }), 15, qa("c4-s4step")),
		completed(standaloneOther, 20),
	]);
	check(rec, standaloneGain === "codex +0, claude +1", `one with a standalone step on another agent counts, for its conversation's agent: ${standaloneGain}`);
	for (const [id, label] of [[single, "single agent"], [changedFirst, "changed before anything ran"], [standaloneOther, "standalone step on another agent"]]) {
		const row = await listedRow(id);
		check(rec, row?.status === "completed", `the ${label} workflow is completed on the server: ${row?.status}`);
	}
	check(rec, (await listedRow(twoAgents))?.agent === "codex", "the two-agent workflow is still listed, with its current agent");
}

/** C5: the hub's recovery agent, set, changed and cleared; then an older hub's workflow without the key. */
async function caseC5(rec) {
	const dir = path.join(WORK, "c5");
	fs.mkdirSync(dir, { recursive: true });
	const created = await hub("POST", "/api/workflows", { name: qa("c5"), runner: "claude", workdir: dir, sandbox: "host" });
	need(rec, created.status === 200 && created.json?.workflow?.id, `the hub creates the C5 workflow: HTTP ${created.status}`);
	const id = created.json.workflow.id;
	results.created.push({ what: "hub workflow (C5)", id });
	await waitUntil(async () => (await detailOf(id)) !== null, CASE_WAIT_MS, "the server does not hold the C5 workflow");
	const recoveryIs = async (expected) => waitUntil(async () => {
		const d = await detailOf(id);
		return d && Object.prototype.hasOwnProperty.call(d.workflow, "recoveryAgent") && d.workflow.recoveryAgent === expected ? d : null;
	}, CASE_WAIT_MS, `the server's recoveryAgent does not become ${JSON.stringify(expected)}`);

	// A3: the hub sends the key also when it is null, in every one of the three kinds (a step makes it send a plan).
	const stepAdded = await hub("POST", `/api/workflows/${id}/steps`, { description: "QA- a step that never runs" });
	need(rec, stepAdded.status === 200, `the hub adds a step (never run): HTTP ${stepAdded.status}`);
	await recoveryIs(null);
	const setIt = await hub("PATCH", `/api/workflows/${id}/recovery-agent`, { recoveryRunner: "codex" });
	check(rec, setIt.status === 200, `the hub sets the recovery agent to codex: HTTP ${setIt.status}`);
	await recoveryIs("codex");
	check(rec, (await listedRow(id))?.recoveryAgent === "codex", "the list says codex too");

	const changedIt = await hub("PATCH", `/api/workflows/${id}/recovery-agent`, { recoveryRunner: "claude" });
	check(rec, changedIt.status === 200, `the hub changes the recovery agent to claude: HTTP ${changedIt.status}`);
	await recoveryIs("claude");

	const cleared = await hub("PATCH", `/api/workflows/${id}/recovery-agent`, { recoveryRunner: null });
	check(rec, cleared.status === 200, `the hub clears it (null): HTTP ${cleared.status}`);
	await recoveryIs(null);
	check(rec, (await listedRow(id))?.recoveryAgent === null, "the list says null: the workflow's own agent");
	check(rec, (await detailOf(id))?.workflow?.agent === "claude", "the workflow's own agent is claude all along: its recovery's is another thing");
	for (const kind of ["workflow.created", "workflow.updated", "workflow.plan"]) {
		const sent = await waitUntil(async () => {
			const list = await eventsOf(id, kind);
			return list.length > 0 ? list : null;
		}, CASE_WAIT_MS, `the hub sent no ${kind}`);
		check(rec, sent.every((e) => Object.prototype.hasOwnProperty.call(e.data ?? {}, "recovery_agent")), `${kind} carries recovery_agent (${sent.length}: ${sent.map((e) => JSON.stringify(e.data?.recovery_agent)).join(", ")})`);
	}

	const older = qa("c5-older");
	await ingest([ev("workflow.created", older, { name: "older hub", agent: "claude", sandbox: "host" }, 0), ev("usage.snapshot", older, usage("claude", 0.1), 5, qa("c5-old-s"))]);
	await waitUntil(async () => (await listedRow(older)) !== null, CASE_WAIT_MS, "the server does not list the older hub's workflow");
	const olderDetail = await detailOf(older);
	check(rec, olderDetail && !Object.prototype.hasOwnProperty.call(olderDetail.workflow, "recoveryAgent"), "a workflow whose hub never sent the key has no recoveryAgent in the detail");
	check(rec, !Object.prototype.hasOwnProperty.call((await listedRow(older)) ?? {}, "recoveryAgent"), "and none in the list");
}

/** C6: the database of main opens with this code and answers as main's code does; malformed events break nothing. */
async function caseC6(rec) {
	const dir = path.join(SERVER_COPIES, "upgrade");
	fs.mkdirSync(dir, { recursive: true });
	const fixture = path.join(REPO_DIR, "test", "fixtures", "change-agent", "main-written.db");
	need(rec, fs.existsSync(fixture), "the fixture written by main is in the repository");
	const golden = JSON.parse(fs.readFileSync(path.join(REPO_DIR, "test", "fixtures", "change-agent", "main-answers.json"), "utf8"));
	const mainTree = path.join(dir, "main-tree");
	const archive = path.join(dir, "main.tar");
	execFileSync("git", ["-C", REPO_DIR, "archive", "--output", archive, "main"]);
	fs.mkdirSync(mainTree, { recursive: true });
	execFileSync("tar", ["-xf", archive, "-C", mainTree]);
	fs.symlinkSync(path.join(REPO_DIR, "node_modules"), path.join(mainTree, "node_modules"), "dir");

	const copies = {};
	for (const name of ["new", "main"]) {
		const cdir = path.join(dir, name);
		fs.mkdirSync(cdir, { recursive: true });
		fs.copyFileSync(fixture, path.join(cdir, "target-server.db"));
		copies[name] = { db: path.join(cdir, "target-server.db"), control: path.join(cdir, "control.db"), port: await freePortNotLive(new Set([String(new URL(SERVER).port)])) };
	}
	const boot = (name, cwd, extraEnv) => {
		const log = fs.openSync(path.join(dir, `${name}.log`), "w", 0o600);
		const child = spawn(process.execPath, ["server.mjs"], {
			cwd,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME,
				PORT: String(copies[name].port),
				HOST: "127.0.0.1",
				TARGET_SERVER_DB: copies[name].db,
				TARGET_CONTROL_DB: copies[name].control,
				TARGET_SEED_ADMIN_PASSWORD: ADMIN_PASSWORD,
				TARGET_MAIL_TRANSPORT: "file",
				TARGET_SKIP_UI_STALE_CHECK: "1",
				TARGET_DEVICE_LINKING_MODE: "optional",
				...extraEnv,
			},
			stdio: ["ignore", log, log],
		});
		CHILDREN.push(child);
		return child;
	};
	const newChild = boot("new", REPO_DIR, { TARGET_INGEST_TOKEN: INGEST_TOKEN });
	const mainChild = boot("main", mainTree, { TARGET_INGEST_TOKEN: INGEST_TOKEN });
	const originOf = (name) => `http://127.0.0.1:${copies[name].port}`;
	const sessions = {};
	try {
		for (const name of ["new", "main"]) {
			await waitUntil(async () => (await request(originOf(name), "GET", "/health")).status === 200, 60_000, `the ${name} copy did not start`);
			const res = await request(originOf(name), "POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
			const pair = res.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
			if (!pair) throw new CaseFailed(`no session on the ${name} copy: HTTP ${res.status}`);
			addSecret(pair.slice("target_auth=".length));
			sessions[name] = pair;
		}
		rec.checks.push("both copies start on the fixture's copy and sign in");
		const get = (name, route) => request(originOf(name), "GET", route, { cookie: sessions[name] });

		const listNew = await get("new", "/api/workflows?limit=1000");
		const listMain = await get("main", "/api/workflows?limit=1000");
		check(rec, listNew.status === 200 && listMain.status === 200, "both copies list their workflows");
		const rows = (res) => (res.json?.workflows ?? []).map((w) => ({ ...w })).sort((a, b) => a.workflowId.localeCompare(b.workflowId));
		check(rec, JSON.stringify(rows(listNew)) === JSON.stringify(rows(listMain)), "the workflow list is the same on both: agents, costs, tokens, statuses");
		const goldenRows = new Map(golden.answers.workflows.map((w) => [w.workflowId, w]));
		const agreeWithGolden = rows(listNew).every((w) => {
			const g = goldenRows.get(w.workflowId);
			return g && g.agent === w.agent && g.costUsd === w.costUsd && JSON.stringify(g.tokens) === JSON.stringify(w.tokens);
		});
		check(rec, agreeWithGolden && rows(listNew).length === golden.answers.workflows.length, "the list agrees with main's golden answers (agents, costs, tokens)");

		const eventsNew = (await get("new", "/api/events?limit=500")).json?.events ?? [];
		const eventsMain = (await get("main", "/api/events?limit=500")).json?.events ?? [];
		check(rec, eventsNew.length === golden.events && JSON.stringify(eventsNew) === JSON.stringify(eventsMain), `every event main stored is kept and listed the same: ${eventsNew.length} of ${golden.events}`);

		// A usage session now says which agent ran it (contract S3). Main has no such key: it is taken out to compare
		// everything else, and its values are checked on their own.
		const sessionAgents = {};
		const withoutAgents = (id, usageOf) => {
			if (!usageOf) return usageOf;
			const out = { ...usageOf };
			for (const key of ["sessions", "standaloneSessions"]) {
				if (Array.isArray(out[key])) out[key] = out[key].map(({ agent, ...rest }) => {
					sessionAgents[`${id}/${rest.sessionId}`] = agent;
					return rest;
				});
			}
			return out;
		};
		let details = 0;
		const detailMismatch = [];
		for (const w of rows(listNew)) {
			const a = await get("new", `/api/workflows/${encodeURIComponent(w.workflowId)}`);
			const b = await get("main", `/api/workflows/${encodeURIComponent(w.workflowId)}`);
			details += 1;
			const now = { ...a.json, usage: withoutAgents(w.workflowId, a.json?.usage) };
			for (const key of new Set([...Object.keys(now), ...Object.keys(b.json ?? {})])) {
				if (JSON.stringify(now[key] ?? null) !== JSON.stringify(b.json?.[key] ?? null)) detailMismatch.push(`${w.workflowId}.${key}`);
			}
		}
		check(rec, details > 0 && detailMismatch.length === 0, `the details are the same on both (${details} workflows, every key)${detailMismatch.length ? `, differ at ${detailMismatch.join(", ")}` : ""}`);
		const wantAgents = { "fx-api/fx-api-s1": "claude-code", "fx-api/fx-api-sa": "codex", "fx-docs/fx-docs-s1": "codex", "fx-plan/fx-plan-s1": "free-code", "fx-noname/fx-noname-s1": "gemini-cli", "fx-old/fx-old-s1": "codex" };
		const agentPairs = (map) => JSON.stringify(Object.entries(map).sort(([x], [y]) => x.localeCompare(y)));
		check(rec, agentPairs(sessionAgents) === agentPairs(wantAgents), `the one key main did not send, each session's agent, names the agent that ran it: ${agentPairs(sessionAgents)}`);

		const remoteNew = await get("new", "/api/sync/remote-workflows");
		const remoteMain = await get("main", "/api/sync/remote-workflows");
		check(rec, JSON.stringify(remoteNew.json?.remote_workflows ?? []) === JSON.stringify(remoteMain.json?.remote_workflows ?? []), "the remote workflows are the same on both, with their agents");

		const estimateMismatch = [];
		for (const agent of ["claude-code", "codex", "free-code", "gemini-cli"]) {
			const a = await get("new", `/api/pricing/estimate?agent=${agent}`);
			const b = await get("main", `/api/pricing/estimate?agent=${agent}`);
			if (JSON.stringify(a.json) !== JSON.stringify(b.json)) estimateMismatch.push(agent);
		}
		check(rec, estimateMismatch.length === 0, `the estimates are the same on both${estimateMismatch.length ? `, differ for ${estimateMismatch.join(", ")}` : ""}`);

		const filterOf = async (name, agent) => ((await get(name, `/api/workflows?limit=1000&agent=${agent}`)).json?.workflows ?? []).map((w) => w.workflowId).sort();
		const filterDiff = [];
		for (const agent of ["claude-code", "free-code", "gemini-cli"]) {
			if (JSON.stringify(await filterOf("new", agent)) !== JSON.stringify(await filterOf("main", agent))) filterDiff.push(agent);
		}
		const codexNew = await filterOf("new", "codex");
		const codexMain = await filterOf("main", "codex");
		const expectedCodex = [...new Set([...codexMain, "fx-api"])].sort();
		check(rec, filterDiff.length === 0 && JSON.stringify(codexNew) === JSON.stringify(expectedCodex), `the agent filters are main's, and codex also finds fx-api, the workflow with a standalone codex step${filterDiff.length ? ` (differ: ${filterDiff.join(", ")})` : ""}`);

		const send = (name, events) => request(originOf(name), "POST", "/ingest", { body: { batch_id: randomBytes(8).toString("hex"), instance_id: INSTANCE, version: "0.9.0", schema_version: 1, sent_at: at(0), user: { display_name: "QA" }, events }, bearer: INGEST_TOKEN });

		// The same events of an older hub (no recovery_agent, no workflow.agent_changed, usage without an agent, one
		// workflow that no event names) go to both copies: the same agents, costs and statuses come out.
		const oldUsage = (extra = {}) => ({ model: "m-fx", input_tokens: 1000, output_tokens: 700_000, cache_read: 0, cache_creation: 0, turns: 2, cost_usd: null, ...extra });
		const olderHub = [
			ev("workflow.created", qa("c6-old"), { name: "older hub", agent: "claude-code", sandbox: "docker" }, 0),
			ev("step.added", qa("c6-old"), { step_id: qa("c6-old-1"), order_index: 0, description: "one" }, 1),
			ev("usage.snapshot", qa("c6-old"), oldUsage(), 10, qa("c6-old-s")),
			ev("workflow.updated", qa("c6-old"), { name: "older hub", agent: "claude-code", sandbox: "docker" }, 12),
			ev("workflow.status_changed", qa("c6-old"), { from: "running", to: "completed", manual: false }, 20),
			ev("step.added", qa("c6-unnamed"), { step_id: qa("c6-unnamed-1"), order_index: 0, description: "one" }, 1),
			ev("usage.snapshot", qa("c6-unnamed"), oldUsage({ agent: "codex" }), 10, qa("c6-unnamed-s")),
		];
		const taken = [await send("new", olderHub), await send("main", olderHub)];
		check(rec, taken.every((r) => r.status === 200 && (r.json?.accepted ?? []).length === olderHub.length), `both copies take the older hub's events: HTTP ${taken.map((r) => r.status).join(", ")}`);
		const plain = async (name, id) => {
			const res = await get(name, `/api/workflows/${encodeURIComponent(id)}`);
			const w = res.json?.workflow ?? {};
			return { keys: Object.keys(w).sort(), name: w.name, agent: w.agent, status: w.status, cost: w.costUsd, tokens: w.tokens, steps: w.stepsTotal, sessions: (res.json?.usage?.sessions ?? []).map((x) => [x.sessionId, x.costUsd, x.costSource]) };
		};
		for (const [id, agent] of [[qa("c6-old"), "claude-code"], [qa("c6-unnamed"), "codex"]]) {
			const [a, b] = [await plain("new", id), await plain("main", id)];
			check(rec, a.agent === agent && a.cost > 0 && JSON.stringify(a) === JSON.stringify(b), `an older hub's workflow gives what main gives: agent ${a.agent}, cost ${a.cost}, status ${a.status}, no new key`);
		}

		// S2, for a row that was in the database: its hub reports another agent, and the server's answers follow.
		const remoteA = (remoteNew.json?.remote_workflows ?? []).find((r) => r.local_id === "fx-api");
		need(rec, remoteA?.agent === "claude-code", "a remote workflow written by main is claude-code before its hub's change");
		const change = await send("new", [ev("workflow.updated", "fx-api", { name: "Fixture API", agent: "codex", sandbox: "docker" }, 30)]);
		check(rec, change.status === 200 && (change.json?.accepted ?? []).length === 1, `its hub's change is taken: HTTP ${change.status}`);
		const remoteAfter = (await get("new", "/api/sync/remote-workflows")).json?.remote_workflows ?? [];
		const oneAfter = (await get("new", `/api/sync/remote-workflows/${remoteA.id}`)).json?.remote_workflow;
		check(rec, remoteAfter.find((r) => r.id === remoteA.id)?.agent === "codex" && oneAfter?.agent === "codex", `the row that existed already says codex in the list and in its detail: ${oneAfter?.agent}`);
		const others = (list) => JSON.stringify(list.filter((r) => r.id !== remoteA.id));
		check(rec, others(remoteAfter) === others(remoteNew.json?.remote_workflows ?? []), "the other remote workflows are as they were");

		// Malformed workflow.agent_changed payloads: stored, and no answer breaks.
		const payloads = [{ from: 5 }, null, ["an", "array"], "text", 7, {}, { from: {}, to: [], model: 1, effort: false, step_id: 9, step_number: "x" }, { from: "claude", to: null, step_number: -1 }, { agent: 5 }, { agent: "" }];
		const malformed = payloads.map((data, i) => ({ id: randomBytes(12).toString("hex"), kind: "workflow.agent_changed", workflow_id: "fx-docs", created_at: at(100 + i), data }));
		malformed.push({ id: randomBytes(12).toString("hex"), kind: "workflow.agent_changed", workflow_id: "fx-docs" });
		const sent = await send("new", malformed);
		check(rec, sent.status === 200 && (sent.json?.rejected ?? []).length === 0, `the malformed payloads are accepted and stored: HTTP ${sent.status}`);
		const after = await get("new", "/api/events?workflow=fx-docs&kind=workflow.agent_changed&limit=50");
		const storedIds = new Set((after.json?.events ?? []).map((e) => e.id));
		check(rec, after.status === 200 && malformed.every((e) => storedIds.has(e.id)), `the ${malformed.length} malformed events are listed by the filter of their kind: ${storedIds.size}`);
		const docAfter = await get("new", "/api/workflows/fx-docs");
		check(rec, docAfter.status === 200 && docAfter.json?.workflow?.agent === "codex", "the workflow still answers with codex after them");
		const listAfter = await get("new", "/api/workflows?limit=1000");
		check(rec, listAfter.status === 200 && (listAfter.json?.workflows ?? []).find((w) => w.workflowId === "fx-docs")?.agent === "codex", "the list still answers with codex after them");
		const broken = [];
		for (const route of ["/api/stats", "/api/events?limit=500", "/api/events?agent=codex&limit=500", "/api/workflows?limit=1000&agent=codex", "/api/pricing/estimate?agent=codex", "/api/settings/pricing", "/api/sync/remote-workflows"]) {
			const res = await get("new", route);
			if (res.status !== 200 || res.json === null) broken.push(`${route}: HTTP ${res.status}`);
		}
		check(rec, broken.length === 0, `every other answer still comes: stats, activity, filters, estimate, prices, remote workflows${broken.length ? ` (${broken.join(", ")})` : ""}`);
	} finally {
		await stopChild(newChild, "the copy of this code (C6)");
		await stopChild(mainChild, "the copy of main (C6)");
	}
}

const CASE_FUNCTIONS = { C1: caseC1, C2: caseC2, C3: caseC3, C4: caseC4, C5: caseC5, C6: caseC6 };

// --- Seeding for the browser cases (C7, C8) ----------------------------------------------------

/** A model id as long as the longest real ones: it must wrap at 390 px, not widen the page. */
const LONG_MODEL = "QA-seed-provider/qa-coder-ultra-long-context-preview-2026-12-30-with-extended-thinking-1m";

async function seed() {
	// Idempotent: the QA-seed rows of an earlier seed go first, then the same data is written again.
	purge({ pattern: "QA-seed-%" });
	const prices = await createPrices(SEED_MODEL);
	const s = s0;
	const planStep = (i, status) => ({ step_id: i === 5 ? s("step") : s(`step-${i}`), kind: "agent", order_index: i - 1, description: `QA- step ${i}`, status, phase: null, selected: true, recover_on_failure: true });
	const plan = (statuses) => statuses.map((status, i) => planStep(i + 1, status));
	const changed = (from, to, extra = {}) => ({ from, to, model: null, effort: null, step_id: null, step_number: null, ...extra });
	await ingest([
		// The two conversations, the change at step 5, the recovery's own agent, then a late snapshot of claude's.
		ev("workflow.created", s("changed"), { name: "QA-seed changed", agent: "claude", sandbox: "host", recovery_agent: null }, 0),
		ev("usage.snapshot", s("changed"), usage("claude", 1, { model: SEED_MODEL }), 10, s("changed-claude")),
		ev("workflow.updated", s("changed"), { name: "QA-seed changed", agent: "codex", sandbox: "host", recovery_model: null, recovery_effort: "high", recovery_agent: "codex" }, 20),
		ev("workflow.agent_changed", s("changed"), changed("claude", "codex", { step_id: s("step"), step_number: 5 }), 21),
		ev("workflow.plan", s("changed"), { name: "QA-seed changed", status: "running", status_manual: false, recovery_model: null, recovery_effort: "high", recovery_agent: "codex", steps: plan(["done", "done", "done", "done", "running"]), quota_wait: null }, 22),
		ev("usage.snapshot", s("changed"), usage("codex", 1, { model: SEED_MODEL }), 30, s("changed-codex")),
		ev("usage.snapshot", s("changed"), usage("claude", 1.25, { model: SEED_MODEL }), 31, s("changed-claude")),
		// No step pending; a model and an effort; the recovery runs with the workflow's agent.
		ev("workflow.created", s("no-step"), { name: "QA-seed no step", agent: "claude", sandbox: "host", recovery_agent: "claude" }, 0),
		ev("workflow.updated", s("no-step"), { name: "QA-seed no step", agent: "codex", sandbox: "host", recovery_agent: null }, 4),
		ev("workflow.agent_changed", s("no-step"), changed("claude", "codex", { model: "gpt-x", effort: "xhigh" }), 5),
		// A long model id, for the width.
		ev("workflow.created", s("long"), { name: "QA-seed long model", agent: "free-code", sandbox: "docker", recovery_agent: "free-code" }, 0),
		ev("workflow.agent_changed", s("long"), changed("claude", "free-code", { model: LONG_MODEL, effort: "medium", step_id: s("long-step"), step_number: 12 }), 6),
		// Partial and wrong payloads: every line must still read.
		ev("workflow.created", s("malformed"), { name: "QA-seed malformed", agent: "codex", sandbox: "host" }, 0),
		ev("workflow.agent_changed", s("malformed"), { from: 5, to: {}, step_number: "x" }, 5),
		ev("workflow.agent_changed", s("malformed"), {}, 6),
		ev("workflow.agent_changed", s("malformed"), null, 7),
		ev("workflow.agent_changed", s("malformed"), ["an", "array"], 8),
		ev("workflow.agent_changed", s("malformed"), "text", 9),
		ev("workflow.agent_changed", s("malformed"), { from: "claude", to: null, model: 7, effort: false, step_number: -1 }, 10),
		// An older hub: no recovery_agent, no change.
		ev("workflow.created", s("older"), { name: "QA-seed older hub", agent: "claude", sandbox: "host" }, 0),
		ev("usage.snapshot", s("older"), usage("claude", 0.5, { model: SEED_MODEL }), 5, s("older-claude")),
	], SEED_INSTANCE);

	// Two remote workflows of one client: the hub took the first (its local workflow is QA-seed-changed, created with
	// claude and now codex) and has reported nothing about the second.
	const reg = await srv("POST", "/api/sync/register", { name: s("client") });
	if (reg.status !== 201) throw new Error(`register the seed client: HTTP ${reg.status}`);
	addSecret(reg.json.client_token);
	const create = async (name, agent) => {
		const res = await srv("POST", "/api/sync/remote-workflows", { client_id: reg.json.client_id, name, agent });
		if (!res.json?.remote_workflow?.id) throw new Error(`create the remote workflow ${name}: HTTP ${res.status}`);
		return res.json.remote_workflow.id;
	};
	const remotes = { changed: await create(s("remote-changed"), "claude") };
	const client = (method, route, body) => request(SERVER, method, route, { body, bearer: reg.json.client_token });
	const command = ((await client("GET", "/api/sync/commands")).json?.commands ?? []).find((c) => c.type === "workflow.create");
	if (!command) throw new Error("the seed client was given no workflow.create");
	const ack = await client("POST", `/api/sync/commands/${command.id}/ack`, { status: "applied", remote_id: remotes.changed, local_id: s("changed") });
	if (ack.status !== 200) throw new Error(`acknowledge the seed client's workflow.create: HTTP ${ack.status} ${JSON.stringify(ack.json)}`);
	remotes.unreported = await create(s("remote-unreported"), "free-code");
	return { prices, remotes };
}
const s0 = (name) => `QA-seed-${name}`;

// --- Cleanup: the rows of this run (or every QA- row, for --clean) ------------------------------

function purge({ pattern, hubWorkflowIds = [], hubInstanceIds = [], remoteIds = [], clientIds = [] }) {
	const db = new DatabaseSync(SERVER_DB);
	db.exec("PRAGMA busy_timeout = 10000");
	const counts = {};
	const run = (label, sql, params = []) => {
		counts[label] = Number(db.prepare(sql).run(...params).changes);
	};
	const count = (sql, params = []) => Number(db.prepare(sql).get(...params).n);
	// The rows whose names carry `pattern` (a LIKE pattern), and the hub's own ids of this run.
	const like = pattern;
	const ids = (list) => list.map(() => "?").join(",") || "NULL";
	try {
		db.exec("BEGIN IMMEDIATE");
		const clientSql = `SELECT id FROM clients WHERE name LIKE ?`;
		const qaClients = db.prepare(clientSql).all(like).map((r) => r.id);
		const allClients = [...new Set([...qaClients, ...clientIds])];
		const remoteSql = `SELECT id FROM remote_workflows WHERE name LIKE ? OR client_id IN (${ids(allClients)})`;
		const qaRemotes = db.prepare(remoteSql).all(like, ...allClients).map((r) => r.id);
		const allRemotes = [...new Set([...qaRemotes, ...remoteIds])];
		run("remote_workflow_steps", `DELETE FROM remote_workflow_steps WHERE remote_id IN (${ids(allRemotes)})`, allRemotes);
		run("commands", `DELETE FROM commands WHERE remote_id IN (${ids(allRemotes)}) OR client_id IN (${ids(allClients)})`, [...allRemotes, ...allClients]);
		run("remote_workflows", `DELETE FROM remote_workflows WHERE id IN (${ids(allRemotes)})`, allRemotes);
		run("remote_resources", `DELETE FROM remote_resources WHERE client_id IN (${ids(allClients)})`, allClients);
		run("sync_events", `DELETE FROM sync_events WHERE client_id IN (${ids(allClients)})`, allClients);
		run("clients", `DELETE FROM clients WHERE id IN (${ids(allClients)})`, allClients);
		const eventWhere = `workflow_id LIKE ? OR instance_id LIKE ? OR workflow_id IN (${ids(hubWorkflowIds)}) OR instance_id IN (${ids(hubInstanceIds)})`;
		run("events", `DELETE FROM events WHERE ${eventWhere}`, [like, like, ...hubWorkflowIds, ...hubInstanceIds]);
		run("instances", `DELETE FROM instances WHERE instance_id LIKE ? OR instance_id IN (${ids(hubInstanceIds)})`, [like, ...hubInstanceIds]);
		run("pricing_rules", `DELETE FROM pricing_rules WHERE model LIKE ?`, [like]);
		db.exec("COMMIT");
		const left = {
			events: count(`SELECT COUNT(*) AS n FROM events WHERE ${eventWhere}`, [like, like, ...hubWorkflowIds, ...hubInstanceIds]),
			clients: count(`SELECT COUNT(*) AS n FROM clients WHERE name LIKE ?`, [like]),
			remote_workflows: count(`SELECT COUNT(*) AS n FROM remote_workflows WHERE name LIKE ?`, [like]),
			pricing_rules: count(`SELECT COUNT(*) AS n FROM pricing_rules WHERE model LIKE ?`, [like]),
			instances: count(`SELECT COUNT(*) AS n FROM instances WHERE instance_id LIKE ? OR instance_id IN (${ids(hubInstanceIds)})`, [like, ...hubInstanceIds]),
			named_events: count(`SELECT COUNT(*) AS n FROM events WHERE json_extract(data, '$.name') LIKE ?`, [like]),
		};
		return { deleted: counts, left };
	} catch (err) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// Nothing to roll back.
		}
		throw err;
	} finally {
		db.close();
	}
}

async function cleanupRun(state) {
	const report = { remotesDeleted: 0, pricesDeleted: 0, hubStopped: false, purge: null, left: null, errors: [] };
	// The server's own copies of this run's remotes go first (the hub is still listening), then its prices.
	for (const id of state.remoteIds) {
		const res = await srv("DELETE", `/api/sync/remote-workflows/${id}`, {}).catch(() => ({ status: 0 }));
		if (res.status === 200 || res.status === 404) report.remotesDeleted += 1;
		else report.errors.push(`delete remote ${id}: HTTP ${res.status}`);
	}
	for (const id of state.priceIds) {
		const res = await srv("DELETE", `/api/settings/pricing/${id}`).catch(() => ({ status: 0 }));
		if (res.status === 200 || res.status === 404) report.pricesDeleted += 1;
		else report.errors.push(`delete price ${id}: HTTP ${res.status}`);
	}
	if (HUB_CHILD) {
		await stopChild(HUB_CHILD, "the hub this script started");
		report.hubStopped = true;
	}
	const hubInstanceIds = [];
	const hubWorkflowIds = [...state.hubWorkflowIds];
	if (state.all) {
		// A run that was cut short leaves its hub's workflows, whose ids say nothing: they are found by their names.
		const db = new DatabaseSync(SERVER_DB, { readOnly: true });
		try {
			for (const row of db.prepare("SELECT DISTINCT workflow_id AS id FROM events WHERE json_extract(data, '$.name') LIKE 'QA-%'").all()) if (row.id) hubWorkflowIds.push(row.id);
		} finally {
			db.close();
		}
	}
	if (hubWorkflowIds.length > 0) {
		const db = new DatabaseSync(SERVER_DB, { readOnly: true });
		try {
			for (const row of db.prepare(`SELECT DISTINCT instance_id AS id FROM events WHERE workflow_id IN (${hubWorkflowIds.map(() => "?").join(",")})`).all(...hubWorkflowIds)) {
				if (row.id) hubInstanceIds.push(row.id);
			}
		} finally {
			db.close();
		}
	}
	try {
		report.purge = purge({ pattern: state.all ? "QA-%" : `%${RUN_ID}%`, hubWorkflowIds, hubInstanceIds, remoteIds: state.remoteIds, clientIds: state.clientIds });
		report.left = report.purge.left;
	} catch (err) {
		report.errors.push(`purge: ${err.message}`);
	}
	const leftAny = report.left && Object.values(report.left).some((n) => n > 0);
	if (leftAny) report.errors.push("rows are left behind");
	try {
		fs.rmSync(ROOT, { recursive: true, force: true });
	} catch (err) {
		report.errors.push(`remove ${ROOT}: ${err.message}`);
	}
	return report;
}

// --- The run ---------------------------------------------------------------------------------

async function main() {
	// Guards that need the tree and the server, all before anything is started.
	const problem = hubTreeProblem();
	if (problem) {
		say(`contract gap: ${problem}`);
		results.notes.push(`contract gap: ${problem}`);
		writeResults();
		removeRoot();
		process.exit(1);
	}
	results.hub.branch = require_git(["branch", "--show-current"]);
	results.hub.commit = require_git(["rev-parse", "--short", "HEAD"]);
	try {
		COOKIE = await signIn();
	} catch (err) {
		removeRoot();
		refuse(`the server at ${SERVER} does not answer as the QA server (${err.message}). Start the throwaway server first; nothing was started`);
	}

	const state = { all: false, remoteIds: [], priceIds: [], clientIds: [], hubWorkflowIds: [] };
	let exitCode = 0;
	let planned = [];

	if (MODE === "clean") {
		state.all = true;
		const report = await cleanupRun(state);
		say(`cleanup: ${Object.entries(report.purge?.deleted ?? {}).map(([k, v]) => `${k} ${v}`).join(", ") || "nothing"}; left ${report.left ? Object.values(report.left).reduce((a, b) => a + b, 0) : "unknown"}${report.errors.length ? `; errors: ${report.errors.join("; ")}` : ""}`);
		removeRoot();
		process.exit(report.errors.length === 0 ? 0 : 1);
	}

	if (MODE === "seed") {
		const seeded = await seed();
		state.priceIds = seeded.prices;
		say(`seed: QA-seed workflows changed, no-step, long, malformed, older; remote workflows changed ${seeded.remotes.changed}, unreported ${seeded.remotes.unreported}; prices ${seeded.prices.length}. Data kept: run with --clean to remove it.`);
		removeRoot();
		process.exit(0);
	}

	planned = CASE_FILTER ?? PLANNED_CASES;
	let hubError = null;
	try {
		await startHub();
		say(`hub: started from ${HUB_REPO} (${results.hub.commit}) on 127.0.0.1:${results.hub.port}; linked to the server`);
	} catch (err) {
		hubError = err;
		say(`FAIL setup: the hub did not start or link: ${err.message}`);
	}

	try {
		let priceError = null;
		if (!hubError) {
			try {
				const prices = await createPrices(MODEL);
				state.priceIds.push(...prices);
				results.created.push({ what: "prices (C3, C4, C6 model)", model: MODEL, ids: prices });
			} catch (err) {
				priceError = err;
			}
			state.clientIds.push(HUB_CLIENT.id);
		}
		if (priceError) {
			for (const id of planned) results.cases.push({ id, title: CASE_TITLES[id], status: "failed", checks: [], failures: [`the QA prices were not created: ${priceError.message}`] });
		} else if (!hubError) {
			const started = await Promise.allSettled(planned.map(async (id) => {
				const rec = { id, title: CASE_TITLES[id], status: "running", seconds: null, checks: [], failures: [] };
				const since = Date.now();
				results.cases.push(rec);
				try {
					await Promise.race([
						CASE_FUNCTIONS[id](rec),
						new Promise((_, reject) => setTimeout(() => reject(new CaseFailed(`the case took longer than ${CASE_WAIT_MS * 2 / 1000} s`)), CASE_WAIT_MS * 2)),
					]);
				} catch (err) {
					rec.failures.push(err instanceof CaseFailed ? err.message : `error: ${err.message}`);
				}
				rec.status = rec.failures.length === 0 ? "passed" : "failed";
				rec.seconds = Math.round((Date.now() - since) / 1000);
				return rec;
			}));
			for (const outcome of started) if (outcome.status === "rejected") exitCode = 1;
		} else {
			for (const id of planned) results.cases.push({ id, title: CASE_TITLES[id], status: "failed", checks: [], failures: [`the hub did not start: ${hubError.message}`] });
		}
	} finally {
		state.clientIds = results.created.filter((c) => c.what.startsWith("sync client")).map((c) => c.id);
		state.remoteIds = results.created.filter((c) => c.what === "remote workflows (C2)").flatMap((c) => c.ids);
		state.hubWorkflowIds = results.created.filter((c) => c.what.startsWith("hub workflow")).map((c) => c.id);
		results.cleanup = await cleanupRun(state).catch((err) => ({ errors: [err.message] }));
	}

	// The report, in the order of the cases.
	results.cases.sort((a, b) => a.id.localeCompare(b.id));
	let passed = 0;
	let failed = 0;
	for (const rec of results.cases) {
		if (rec.status === "passed") {
			passed += 1;
			say(`PASS ${rec.id} ${rec.title}`);
		} else {
			failed += 1;
			say(`FAIL ${rec.id} ${rec.title}: ${rec.failures.join("; ") || "no result"}`);
		}
	}
	const cleanupBad = (results.cleanup?.errors ?? []).length > 0;
	say(`cleanup: ${results.cleanup?.purge ? Object.entries(results.cleanup.purge.deleted).map(([k, v]) => `${k} ${v}`).join(", ") : "not done"}; left ${results.cleanup?.left ? Object.values(results.cleanup.left).reduce((a, b) => a + b, 0) : "unknown"}${cleanupBad ? `; errors: ${results.cleanup.errors.join("; ")}` : ""}`);
	say(`QA SUMMARY planned=${planned.length} passed=${passed} failed=${failed}`);
	if (failed > 0 || cleanupBad) exitCode = 1;
	writeResults();
	process.exit(exitCode);
}

function writeResults() {
	results.finishedAt = new Date().toISOString();
	fs.writeFileSync(RESULTS_FILE, `${JSON.stringify(maskDeep(results), null, 2)}\n`, { mode: 0o600 });
}

main().catch((err) => {
	say(`FAIL ${MODE === "run" ? "setup" : MODE}: ${err.message}`);
	if (MODE === "run") {
		results.notes.push(`unexpected: ${err.message}`);
		say(`QA SUMMARY planned=${PLANNED_CASES.length} passed=0 failed=${PLANNED_CASES.length}`);
		writeResults();
	}
	removeRoot();
	process.exit(1);
});
