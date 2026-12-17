#!/usr/bin/env node
/**
 * QA API cases C1–C6 for Targets on the server (docs/targets.md).
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 node QA/targets-dashboard/api-cases.mjs
 *
 * Environment:
 *   QA_BASE_URL  the throwaway server (default http://127.0.0.1:8990). Only port 8990 on
 *                127.0.0.1 or localhost is accepted.
 *   QA_DB_PATH   that server's database, opened read-only by C4 (default: TARGET_SERVER_DB
 *                when it is set, else /tmp/target-server-targets-8990.db). Only under /tmp.
 *
 * Prints `PASS C<n> <title>` or `FAIL C<n> <title>: <reason>` per case, then
 * `QA SUMMARY planned=6 passed=<n> failed=<m>`, and writes api-results.json next to this
 * file, without the password, the ingest token or the session cookie.
 * Exit code: 0 only when no case failed, 1 otherwise, 2 when it refuses to run.
 *
 * It can run any number of times on the same database. Every id starts with `QA-` and
 * carries the id of the run, so a run never meets the events of another one; the list
 * checks look at this run's Targets only. A run first removes the Targets of earlier runs
 * (with `target.removed`, the only delete there is). Its own QA-T1 and QA-T3 stay, for the
 * browser cases; their events and workflows have no delete API and stay in /tmp.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

// --- Configuration -------------------------------------------------------------

const BASE = resolveBase(process.env.QA_BASE_URL || "http://127.0.0.1:8990");
const DB_PATH = resolveDbPath(process.env.QA_DB_PATH || process.env.TARGET_SERVER_DB || "/tmp/target-server-targets-8990.db");
const RESULTS_PATH = fileURLToPath(new URL("api-results.json", import.meta.url));
const TIMEOUT_MS = 15_000;

// Throwaway credentials of the QA server; they open nothing else.
const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = "qa-admin-8990";
const INGEST_TOKEN = "qa-ingest-8990";

function refuse(message) {
	console.error(`api-cases.mjs: refusing to run: ${message}`);
	process.exit(2);
}

function resolveBase(value) {
	const url = URL.canParse(value) ? new URL(value) : null;
	if (url?.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.port !== "8990") {
		refuse("QA_BASE_URL must be the throwaway server, http://127.0.0.1:8990");
	}
	return url.origin;
}

function resolveDbPath(value) {
	const resolved = path.resolve(value);
	if (!resolved.startsWith("/tmp/")) refuse("the database must be the throwaway one, under /tmp");
	return resolved;
}

// --- Output ----------------------------------------------------------------------

const secrets = new Set([ADMIN_PASSWORD, INGEST_TOKEN]);

function redact(text) {
	let out = text;
	for (const value of secrets) out = out.replaceAll(value, "<redacted>");
	return out;
}

const say = (line) => console.log(redact(line.replace(/\s+/g, " ").trim()));

// --- HTTP ------------------------------------------------------------------------

let cookie = null;

/** One JSON request to the base URL, with the admin session unless `session` is false. */
async function call(method, route, { body, headers = {}, session = true } = {}) {
	let response;
	let text;
	try {
		response = await fetch(new URL(route, BASE), {
			method,
			headers: {
				accept: "application/json",
				...(body === undefined ? {} : { "content-type": "application/json" }),
				...(session && cookie ? { cookie } : {}),
				...headers,
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		text = await response.text();
	} catch (err) {
		throw new Error(`${method} ${route} got no answer (${err?.cause?.code ?? err?.name ?? "error"})`);
	}
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		// Not JSON: the status or shape check reports it.
	}
	return { status: response.status, json, setCookie: response.headers.getSetCookie() };
}

async function signIn() {
	const result = await call("POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
	const pair = result.setCookie.map((item) => item.split(";")[0]).find((item) => item.startsWith("target_auth="));
	if (result.status !== 200 || !pair) throw new Error(`could not sign in as ${ADMIN_EMAIL}: HTTP ${result.status} ${result.json?.error ?? ""}`.trim());
	secrets.add(pair.slice("target_auth=".length));
	cookie = pair;
}

// --- Cases -----------------------------------------------------------------------

/** What one case checked and saw. The first failed check ends it. */
class Case {
	checks = [];
	evidence = {};

	check(name, ok, detail) {
		this.checks.push({ name, ok: Boolean(ok), ...(ok || !detail ? {} : { detail }) });
		if (!ok) throw new Error(detail ? `${name} (${detail})` : name);
	}

	equal(name, actual, expected) {
		this.check(name, isDeepStrictEqual(actual, expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}

	/** GETs a route, requires the status and returns the body. */
	async get(route, { status = 200, session = true } = {}) {
		const result = await call("GET", route, { session });
		this.equal(`GET ${route}${session ? "" : " without a session"} answers ${status}`, result.status, status);
		return result.json;
	}

	/** Sends events the way a hub does and requires every one to be accepted. */
	async ingest(events) {
		const result = await call("POST", "/ingest", {
			session: false,
			headers: { authorization: `Bearer ${INGEST_TOKEN}` },
			body: { instance_id: INSTANCE, version: "0.0.0-qa", user: { display_name: "QA-user" }, events },
		});
		this.equal(`/ingest accepts ${[...new Set(events.map((item) => item.kind))].join(", ")}`, [result.status, result.json], [
			200,
			{ accepted: events.map((item) => item.id), rejected: [] },
		]);
	}
}

// --- QA data ---------------------------------------------------------------------

const RUN = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
const qa = (name) => `QA-${name}-${RUN}`;
const INSTANCE = "QA-targets-hub";
const T1 = qa("T1");
const T2 = qa("T2");
const T3 = qa("T3");
/** Exactly the Targets this script creates; other QA-… Targets (QA-E2E, the browser's) are left alone. */
const OWN_TARGET = /^QA-T[123]-[0-9a-z]+$/;
const WORKFLOW = qa("W1");
const PLANNER = qa("planner");
const M1 = qa("M1");
const M2 = qa("M2");
const M3 = qa("M3");

const startedAt = new Date();
const minutesAgo = (minutes) => new Date(startedAt.getTime() - minutes * 60_000).toISOString();
const RELEASE = { version: "v0.1.0", tag: "qa-targets-v0.1.0", created_at: minutesAgo(30) };
const GOAL = "QA goal: the server shows what the hub reports.";
const DONE = "QA done criteria: C1 to C6 pass.";

let sequence = 0;
const event = (kind, data, { workflowId = null, sessionId = null } = {}) => ({
	id: qa(`event-${++sequence}`),
	kind,
	workflow_id: workflowId,
	session_id: sessionId,
	created_at: new Date().toISOString(),
	data,
});

const milestone = (id, position, title, status, extra = {}) => ({
	milestone_id: id,
	position,
	title,
	status,
	created_by: "planner",
	skipped: false,
	workflow_ids: [],
	release: null,
	...extra,
});

const snapshot = (targetId, name, extra) =>
	event("target.snapshot", {
		target_id: targetId,
		name,
		status: "active",
		planner_paused: false,
		goal: GOAL,
		done_criteria: DONE,
		planner_workflow_id: null,
		release_tag_pattern: "qa-targets-v0.N.0",
		milestones: [],
		updated_at: new Date().toISOString(),
		...extra,
	});

/** QA-T1: M1 done and released with one workflow, M2 running, M3 planned. Sent out of order on purpose. */
const snapshotT1 = (currentTitle = "QA-M2 running") =>
	snapshot(T1, "QA-T1", {
		planner_workflow_id: PLANNER,
		milestones: [
			milestone(M3, 3, "QA-M3 planned", "planned"),
			milestone(M1, 1, "QA-M1 done", "done", { workflow_ids: [WORKFLOW], release: RELEASE }),
			milestone(M2, 2, currentTitle, "running", { created_by: "operator" }),
		],
	});

const log = (targetId, milestoneId, kind, message, minutes) =>
	event("target.log", { target_id: targetId, milestone_id: milestoneId, kind, message, created_at: minutesAgo(minutes) });

const SPEND = {
	[WORKFLOW]: { name: "QA-T1 M1 workflow", status: "completed", done: 3, total: 3, input: 120_000, output: 8_000, cost: 1.25 },
	[PLANNER]: { name: "QA-T1 planner", status: "waiting", done: 2, total: 4, input: 30_000, output: 2_000, cost: 0.5 },
};

function workflowEvents(workflowId) {
	const { name, status, done, total, input, output, cost } = SPEND[workflowId];
	const steps = Array.from({ length: total }, (_, index) => ({
		step_id: `${workflowId}-step-${index + 1}`,
		order_index: index,
		kind: "task",
		description: `QA step ${index + 1}`,
		status: index < done ? "done" : "pending",
	}));
	// `context_window` marks the payload as a current hub's, whose input_tokens is the full input.
	const usage = { agent: "claude", input_tokens: input, output_tokens: output, context_window: 200_000, context_tokens: 40_000, cost_usd: cost };
	return [
		event("workflow.created", { name, agent: "claude", sandbox: "host" }, { workflowId }),
		event("workflow.plan", { name, status, steps }, { workflowId }),
		event("usage.snapshot", usage, { workflowId, sessionId: `${workflowId}-session` }),
	];
}

const LOG_T1 = [
	log(T1, null, "operator", "QA log: the oldest entry", 50),
	log(T1, M1, "release", "QA log: v0.1.0", 30),
	log(T1, M2, "decision", "QA log: the newest entry", 10),
];
const LOG_T2 = log(T2, null, "decision", "QA log of QA-T2", 20);

let seeding = null;
/** Sends this run's Targets once: C2 sends them, and a case after a failed C2 still finds them or fails on its own. */
function seed(c) {
	seeding ??= c.ingest([
		...workflowEvents(WORKFLOW),
		...workflowEvents(PLANNER),
		snapshotT1(),
		snapshot(T2, "QA-T2", { status: "achieved", milestones: [milestone(qa("T2-M1"), 1, "QA-M1", "done"), milestone(qa("T2-M2"), 2, "QA-M2", "done")] }),
		snapshot(T3, "QA-T3", { planner_paused: true, milestones: [milestone(qa("T3-M1"), 1, "QA-M1", "planned")] }),
		// The oldest entry is not the first one sent: the order comes from created_at.
		LOG_T1[1],
		LOG_T1[0],
		LOG_T1[2],
		LOG_T2,
	]);
	return seeding;
}

const LIST_FIELDS = [
	"current",
	"displayStatus",
	"estCost",
	"instanceId",
	"lastActivity",
	"milestoneCount",
	"milestones",
	"milestonesDone",
	"name",
	"plannerPaused",
	"status",
	"targetId",
	"tokensIn",
	"tokensOut",
	"user",
	"workflowCount",
];
const DETAIL_FIELDS = [...LIST_FIELDS, "doneCriteria", "goal", "log", "planner", "plannerWorkflowId", "releaseTagPattern"].sort();
const fieldsOf = (value) => Object.keys(value ?? {}).sort();
const pick = (value, ...fields) => Object.fromEntries(fields.map((field) => [field, value?.[field]]));
const TOTAL = {
	tokensIn: SPEND[WORKFLOW].input + SPEND[PLANNER].input,
	tokensOut: SPEND[WORKFLOW].output + SPEND[PLANNER].output,
	estCost: SPEND[WORKFLOW].cost + SPEND[PLANNER].cost,
};

/** This run's rows of the list, by Target id. */
async function listOwn(c, query = "") {
	const body = await c.get(`/api/targets${query}`);
	c.check(`GET /api/targets${query} returns targets[]`, Array.isArray(body?.targets));
	return { all: body.targets, own: body.targets.filter((target) => [T1, T2, T3].includes(target.targetId)) };
}

const CASES = [
	{
		id: "C1",
		title: "the roles catalog has client.targets.manage and the Administrator role holds it",
		async run(c) {
			const { roles, catalog } = await c.get("/api/auth/roles");
			const groups = catalog.groups.filter((group) => group.id === "client.targets");
			c.evidence.group = groups[0];
			c.equal("the catalog has one group client.targets, with exactly this permission", groups, [
				{
					id: "client.targets",
					scope: "client",
					label: "Targets",
					description: "Manage Targets on a connected Target hub",
					permissions: [
						{
							id: "client.targets.manage",
							label: "Manage Targets",
							description:
								"Create and edit Targets, their milestones and workflow links on a connected Target hub, and pause or resume their planner",
						},
					],
				},
			]);
			const administrator = roles.find((role) => role.id === "admin");
			c.evidence.administrator = { name: administrator?.name, permissions: administrator?.permissions.length };
			c.equal("the system role is Administrator", administrator?.name, "Administrator");
			c.check("Administrator holds client.targets.manage", administrator.permissions.includes("client.targets.manage"));
		},
	},
	{
		id: "C2",
		title: "reported Targets are listed, and the status filter works with paused derived",
		async run(c) {
			await seed(c);
			const { own } = await listOwn(c);
			c.evidence.list = own;
			c.equal("the three Targets are listed", own.map((target) => target.targetId).sort(), [T1, T2, T3].sort());
			const [one, two, three] = [T1, T2, T3].map((id) => own.find((target) => target.targetId === id));
			for (const target of own) c.equal(`${target.name} has the contract's fields`, fieldsOf(target), LIST_FIELDS);

			const progress = (target) => pick(target, "milestoneCount", "milestonesDone", "current", "workflowCount", "estCost");
			c.equal("QA-T1 progress, workflows and cost", progress(one), {
				milestoneCount: 3,
				milestonesDone: 1,
				current: { position: 2, title: "QA-M2 running" },
				workflowCount: 1,
				estCost: TOTAL.estCost,
			});
			c.equal("QA-T1 milestones, in position order", one.milestones, [
				{ position: 1, title: "QA-M1 done", status: "done" },
				{ position: 2, title: "QA-M2 running", status: "running" },
				{ position: 3, title: "QA-M3 planned", status: "planned" },
			]);
			c.equal("QA-T1 reporter", pick(one, "name", "instanceId", "user"), { name: "QA-T1", instanceId: INSTANCE, user: "QA-user" });
			c.equal("QA-T2 progress, workflows and cost", progress(two), { milestoneCount: 2, milestonesDone: 2, current: null, workflowCount: 0, estCost: null });
			c.equal("QA-T3 is active with its planner paused", pick(three, "status", "plannerPaused", "displayStatus"), {
				status: "active",
				plannerPaused: true,
				displayStatus: "paused",
			});

			c.evidence.filters = {};
			for (const [status, expected] of [
				["active", [T1]],
				["paused", [T3]],
				["achieved", [T2]],
				["draft", []],
				["abandoned", []],
			]) {
				const filtered = await listOwn(c, `?status=${status}`);
				c.evidence.filters[status] = filtered.own.map((target) => target.name);
				c.equal(`?status=${status} keeps only the right one of the three`, filtered.own.map((target) => target.targetId), expected);
				// Other QA data may be on the server too: every row must still match the filter.
				c.check(`every row of ?status=${status} has that display status`, filtered.all.every((target) => target.displayStatus === status));
			}
		},
	},
	{
		id: "C3",
		title: "the detail has the goal, milestones, release, log and the same totals as the workflows",
		async run(c) {
			await seed(c);
			const { target } = await c.get(`/api/targets/${T1}`);
			c.evidence.target = target;
			c.equal("the detail has the contract's fields", fieldsOf(target), DETAIL_FIELDS);
			c.equal("goal, done criteria and planner", pick(target, "goal", "doneCriteria", "plannerWorkflowId", "releaseTagPattern", "planner"), {
				goal: GOAL,
				doneCriteria: DONE,
				plannerWorkflowId: PLANNER,
				releaseTagPattern: "qa-targets-v0.N.0",
				planner: { workflowId: PLANNER, name: SPEND[PLANNER].name, agent: "claude", status: "waiting", estCost: SPEND[PLANNER].cost },
			});
			c.equal("the milestones in position order, with their workflows and release", target.milestones, [
				{
					milestoneId: M1,
					position: 1,
					title: "QA-M1 done",
					status: "done",
					createdBy: "planner",
					release: { version: RELEASE.version, tag: RELEASE.tag, createdAt: RELEASE.created_at },
					workflows: [
						{
							workflowId: WORKFLOW,
							name: SPEND[WORKFLOW].name,
							status: "completed",
							steps: { done: 3, total: 3 },
							tokensIn: SPEND[WORKFLOW].input,
							tokensOut: SPEND[WORKFLOW].output,
							estCost: SPEND[WORKFLOW].cost,
						},
					],
				},
				{ milestoneId: M2, position: 2, title: "QA-M2 running", status: "running", createdBy: "operator", release: null, workflows: [] },
				{ milestoneId: M3, position: 3, title: "QA-M3 planned", status: "planned", createdBy: "planner", release: null, workflows: [] },
			]);
			const asServed = ({ data }) => ({ kind: data.kind, milestoneId: data.milestone_id, message: data.message, createdAt: data.created_at });
			c.equal("the log entries, newest first", target.log, [...LOG_T1].reverse().map(asServed));

			const { workflows } = await c.get(`/api/workflows?limit=200&instance=${INSTANCE}`);
			const rows = workflows.filter((row) => [WORKFLOW, PLANNER].includes(row.workflowId));
			c.evidence.workflows = rows.map((row) => pick(row, "workflowId", "name", "tokens", "costUsd"));
			c.equal("/api/workflows lists the workflow and the planner", rows.length, 2);
			const sum = (value) => rows.reduce((total, row) => total + value(row), 0);
			const totals = pick(target, "tokensIn", "tokensOut", "estCost");
			c.equal("the totals equal the sum of those rows", totals, {
				tokensIn: sum((row) => row.tokens.input),
				tokensOut: sum((row) => row.tokens.output),
				estCost: sum((row) => row.costUsd),
			});
			c.equal("and they are what was reported", totals, TOTAL);
			c.equal("an unknown Target is unknown_target", await c.get(`/api/targets/${qa("unknown")}`, { status: 404 }), { error: "unknown_target" });
		},
	},
	{
		id: "C4",
		title: "only the newest snapshot is stored, and a removed Target keeps only its log",
		async run(c) {
			await seed(c);
			// Two in one flush, which share a received_at, then one more.
			await c.ingest([snapshotT1("QA-M2 revision 1"), snapshotT1("QA-M2 revision 2")]);
			const last = snapshotT1("QA-M2 running, revision 3");
			await c.ingest([last]);
			c.evidence.snapshotsOfT1 = storedEvents("target.snapshot", T1);
			c.equal("the database holds one target.snapshot of QA-T1, the last one sent", c.evidence.snapshotsOfT1, [last.id]);
			const { target } = await c.get(`/api/targets/${T1}`);
			c.equal("the newest content is served", target.current, { position: 2, title: "QA-M2 running, revision 3" });

			c.equal("before the removal QA-T2 has its snapshot and its log", [storedEvents("target.snapshot", T2).length, storedEvents("target.log", T2)], [1, [LOG_T2.id]]);
			await c.ingest([event("target.removed", { target_id: T2 })]);
			const { own } = await listOwn(c);
			c.equal("QA-T2 is gone from the list", own.map((item) => item.targetId).sort(), [T1, T3].sort());
			c.equal("its detail is 404", await c.get(`/api/targets/${T2}`, { status: 404 }), { error: "unknown_target" });
			c.evidence.eventsOfT2 = { snapshots: storedEvents("target.snapshot", T2), log: storedEvents("target.log", T2) };
			c.equal("the database keeps its log and no snapshot", c.evidence.eventsOfT2, { snapshots: [], log: [LOG_T2.id] });
		},
	},
	{
		id: "C5",
		title: "the routes need a session, and an unknown event kind breaks nothing",
		async run(c) {
			await seed(c);
			for (const route of ["/api/targets", `/api/targets/${T1}`]) {
				c.equal(`${route} without a session says unauthorized`, await c.get(route, { status: 401, session: false }), { error: "unauthorized" });
			}
			const future = event("target.future", { target_id: T1, something_new: { nested: ["QA"] } });
			await c.ingest([future]);
			const { events } = await c.get("/api/events?kind=target.future&limit=20");
			c.evidence.future = events.find((item) => item.id === future.id);
			c.equal("/api/events serves the unknown kind as it came", c.evidence.future?.data, future.data);
			c.check("/api/events still lists the other events", (await c.get("/api/events?limit=50")).events.length > 1);
			c.equal("the Target is not affected", (await c.get(`/api/targets/${T1}`)).target.name, "QA-T1");
		},
	},
	{
		id: "C6",
		title: "a workflow carries the Target and milestone its hub reported",
		async run(c) {
			await seed(c);
			const link = (targetId, milestoneId) =>
				event("workflow.updated", { name: SPEND[WORKFLOW].name, agent: "claude", target_id: targetId, milestone_id: milestoneId }, { workflowId: WORKFLOW });
			const read = async () => pick((await c.get(`/api/workflows/${WORKFLOW}`)).workflow, "targetId", "milestoneId", "target");

			await c.ingest([link(T1, M1)]);
			const linked = { targetId: T1, milestoneId: M1, target: { name: "QA-T1", position: 1, title: "QA-M1 done" } };
			c.evidence.workflow = await read();
			c.equal("GET /api/workflows/:id carries them, with their names", c.evidence.workflow, linked);
			const { workflows } = await c.get(`/api/workflows?limit=200&instance=${INSTANCE}`);
			const row = workflows.find((item) => item.workflowId === WORKFLOW);
			c.equal("so does its row in the list, which the Activity chip reads", pick(row, "targetId", "milestoneId", "target"), linked);

			await c.ingest([link(null, null)]);
			c.equal("an unlinked workflow has none", await read(), { targetId: null, milestoneId: null, target: null });
			await c.ingest([link(T1, M1)]);
			c.equal("linked again, as it stays for the browser cases", await read(), linked);
		},
	},
];

// --- The /tmp database, read-only ---------------------------------------------------

/** The ids of the stored events of one kind for one Target, oldest first. */
function storedEvents(kind, targetId) {
	let database;
	try {
		database = new DatabaseSync(DB_PATH, { readOnly: true });
	} catch {
		throw new Error(`cannot open ${DB_PATH}: set QA_DB_PATH to the database of the server on ${BASE}`);
	}
	try {
		// Without this, a wrong file would look like "no snapshots".
		const hasEvents = database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'events'").get();
		if (!hasEvents || !database.prepare("SELECT 1 FROM events WHERE id = ?").get(LOG_T2.id)) {
			throw new Error(`${DB_PATH} is not the database of the server on ${BASE}: set QA_DB_PATH`);
		}
		return database
			.prepare("SELECT id FROM events WHERE kind = ? AND json_extract(data, '$.target_id') = ? ORDER BY received_at, rowid")
			.all(kind, targetId)
			.map((row) => row.id);
	} finally {
		database.close();
	}
}

// --- Run ---------------------------------------------------------------------------

/** Removes the Targets earlier runs of this script left. Returns their ids. */
async function removeEarlierRuns() {
	const c = new Case();
	const { all } = await listOwn(c);
	const old = all.map((target) => target.targetId).filter((id) => OWN_TARGET.test(id));
	if (old.length > 0) await c.ingest(old.map((id) => event("target.removed", { target_id: id })));
	return old;
}

async function runCase({ id, title, run }, setupError) {
	const c = new Case();
	const started = performance.now();
	let reason = setupError;
	if (!reason) {
		try {
			await run(c);
		} catch (err) {
			reason = err?.message || String(err);
		}
	}
	say(reason ? `FAIL ${id} ${title}: ${reason}` : `PASS ${id} ${title}`);
	return { id, title, result: reason ? "fail" : "pass", ...(reason ? { reason } : {}), ms: Math.round(performance.now() - started), checks: c.checks, evidence: c.evidence };
}

let setupError = null;
let removedFromEarlierRuns = [];
try {
	await signIn();
	removedFromEarlierRuns = await removeEarlierRuns();
} catch (err) {
	setupError = `setup: ${err.message}`;
}
const cases = [];
for (const item of CASES) cases.push(await runCase(item, setupError));

const passed = cases.filter((item) => item.result === "pass").length;
const failed = cases.length - passed;
const results = {
	suite: "targets-dashboard C1-C6",
	baseUrl: BASE,
	database: DB_PATH,
	run: RUN,
	startedAt: startedAt.toISOString(),
	finishedAt: new Date().toISOString(),
	summary: { planned: CASES.length, passed, failed },
	cases,
	removedFromEarlierRuns,
	remains: "QA-T1 and QA-T3 of this run (for the browser cases), and every QA- event and workflow, only in the /tmp database",
};
fs.writeFileSync(RESULTS_PATH, `${redact(JSON.stringify(results, null, "\t"))}\n`);
say(`QA SUMMARY planned=${CASES.length} passed=${passed} failed=${failed}`);
process.exitCode = failed === 0 ? 0 : 1;
