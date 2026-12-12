#!/usr/bin/env node
/**
 * Synthetic production-sized database for the dashboard-load QA (D6).
 *
 * Deletes and re-creates a deterministic database at $TARGET_SERVER_DB (default
 * /tmp/target-server-load-8990.db), with the server's own schema code, so the migrations
 * and the dashboard indexes match. It then writes a manifest next to it
 * (/tmp/target-server-load-8990.manifest.json) with the expected values the case script
 * (api-cases.mjs) checks against.
 *
 * - Only paths under /tmp are touched. The database, its -wal/-shm/-journal files and the
 *   matching control database ($TARGET_CONTROL_DB) are removed first.
 * - Deterministic: a fixed PRNG seed. Timestamps are relative to the run time.
 * - The history is written the way the pre-retention build stored it: every
 *   workflow.plan snapshot is kept (no ingest-time prune), so the server's boot backfill
 *   has real work to do, as it does on production.
 *
 *   node QA/dashboard-load/make-db.mjs
 *   TARGET_SERVER_DB=/tmp/x.db TARGET_CONTROL_DB=/tmp/x-control.db node QA/dashboard-load/make-db.mjs
 *
 * Only Node ≥ 24 built-ins are used.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

const DEFAULT_DB = "/tmp/target-server-load-8990.db";
const DEFAULT_CONTROL = "/tmp/target-server-load-8990-control.db";
const SEED = 8990;
const INSTANCE_COUNT = 20;
const WORKFLOW_COUNT = 420;
const HISTORY_DAYS = 90;
const HEARTBEAT_EVERY_MS = 5 * 60_000;
const DAY = 86_400_000;
const COMMIT_EVERY = 20_000;

function refuseOutsideTmp(label, file) {
	const resolved = path.resolve(file);
	if (!resolved.startsWith("/tmp/") || resolved === "/tmp/") {
		console.error(`make-db.mjs: refusing to touch ${label}=${file} — only files under /tmp are allowed.`);
		process.exit(2);
	}
	return resolved;
}

const dbPath = refuseOutsideTmp("TARGET_SERVER_DB", process.env.TARGET_SERVER_DB ?? DEFAULT_DB);
const controlPath = refuseOutsideTmp("TARGET_CONTROL_DB", process.env.TARGET_CONTROL_DB ?? DEFAULT_CONTROL);
const manifestPath = `${dbPath.replace(/\.db$/, "")}.manifest.json`;
refuseOutsideTmp("manifest", manifestPath);

function removeWithCompanions(file) {
	for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(file + suffix, { force: true });
}
removeWithCompanions(dbPath);
removeWithCompanions(controlPath);
fs.rmSync(manifestPath, { force: true });

// The server's own environment, set before its modules are loaded.
process.env.TARGET_SERVER_DB = dbPath;
process.env.TARGET_CONTROL_DB = controlPath;
process.env.TARGET_SEED_ADMIN_PASSWORD ??= "qa-admin-8990";

const started = performance.now();
const db = await import(path.join(REPO_ROOT, "db.mjs"));
db.open(dbPath);
const handle = db.open();

// --- Deterministic generator ----------------------------------------------

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const rand = mulberry32(SEED);
const between = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = (items) => items[Math.floor(rand() * items.length)];
const pad = (n, width) => String(n).padStart(width, "0");

const runAt = Date.now();
const iso = (msAgo) => new Date(runAt - msAgo).toISOString();

const AGENTS = ["claude-code", "codex", "free-code", "gemini-cli"];
const SANDBOXES = ["docker", "host"];
const IMAGES = ["node:24-bookworm", "python:3.13-slim", "ubuntu:24.04"];
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", null];
const TASKS = ["Build API", "Nightly sync", "Docs refresh", "Lint sweep", "Dependency audit", "Release notes", "Data export", "Mobile review"];
const VERBS = ["Install", "Compile", "Test", "Lint", "Bundle", "Deploy", "Verify", "Document", "Migrate", "Publish"];
const TARGETS = ["the server package", "the dashboard bundle", "the sync client", "the migration set", "the pricing module", "the mobile shell"];
const SENTENCES = [
	"Run the suite with the frozen lockfile and keep the full output for review.",
	"Fail the step on any warning from the linter, not only on errors.",
	"Record the duration and the exit code in the step note before continuing.",
	"Do not touch files outside the package directory named in the task.",
	"Retry once on a network error, then stop and report the last log lines.",
	"Keep the generated artifacts under the build directory and nowhere else.",
	"Compare the new output with the previous run and list every difference.",
	"Use the recorded fixtures instead of calling external services during the step.",
	"Stop at the first failing check and attach the failing assertion to the note.",
	"Write the summary in English and keep it under ten lines.",
	"Verify that the migration is idempotent by running it twice on a copy.",
	"Confirm that the published version matches the tag before announcing it.",
];
const longText = (minChars) => {
	let text = "";
	while (text.length < minChars) text += (text ? " " : "") + pick(SENTENCES);
	return text;
};

const instances = Array.from({ length: INSTANCE_COUNT }, (_, i) => ({
	id: `qa-load-inst-${pad(i + 1, 2)}`,
	user: `QA load user ${pad(i + 1, 2)}`,
	version: `0.9.${i % 3}-qa`,
}));

// --- Output bookkeeping ----------------------------------------------------

const kindCounts = new Map();
const kindBytes = new Map();
let eventSeq = 0;
let planBytes = 0;
let totalBytes = 0;
const agentSet = new Set();
const sandboxSet = new Set();
const planCounts = [];
const sampledWorkflows = [];
let pending = 0;

const insertStmt = handle.prepare(
	`INSERT INTO events (id, instance_id, kind, workflow_id, session_id, version, created_at, received_at, data, device_id, owner_user_id)
	 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
);

function store(instance, kind, workflowId, sessionId, atIso, data) {
	eventSeq += 1;
	const json = JSON.stringify(data ?? {});
	insertStmt.run(`qa-load-${pad(eventSeq, 7)}`, instance.id, kind, workflowId, sessionId, instance.version, atIso, atIso, json);
	kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
	kindBytes.set(kind, (kindBytes.get(kind) ?? 0) + json.length);
	totalBytes += json.length;
	if (kind === "workflow.plan") planBytes += json.length;
	pending += 1;
	if (pending >= COMMIT_EVERY) {
		handle.exec("COMMIT");
		handle.exec("BEGIN");
		pending = 0;
	}
}

// --- Workflows --------------------------------------------------------------

handle.exec("BEGIN");
for (const instance of instances) {
	db.upsertInstance({ instance_id: instance.id, version: instance.version, user: { display_name: instance.user } }, iso(0), null);
}

const historyMs = HISTORY_DAYS * DAY;
for (let w = 0; w < WORKFLOW_COUNT; w += 1) {
	const instance = instances[w % INSTANCE_COUNT];
	const workflowId = `load-wf-${pad(w + 1, 4)}`;
	const name = `${pick(TASKS)} ${pad(w + 1, 4)}`;
	const stepCount = between(6, 20);
	const planCount = between(40, 80);
	const startAgo = between(DAY / 2, historyMs - 3 * DAY);
	const durationMs = Math.min(between(10 * 60_000, 3 * DAY), startAgo - 60_000);
	const t0 = runAt - startAgo;
	const at = (fraction) => new Date(t0 + Math.round(durationMs * fraction)).toISOString();

	const roll = rand();
	const finalStatus = roll < 0.75 ? "completed" : roll < 0.85 ? "failed" : "running";
	const createdSandbox = pick(SANDBOXES);
	const finalSandbox = pick(SANDBOXES);
	const createdImage = createdSandbox === "docker" ? pick(IMAGES) : null;
	const finalImage = finalSandbox === "docker" ? pick(IMAGES) : null;
	const createdAgent = pick(AGENTS);
	const finalAgent = pick(AGENTS);
	const finalRecovery = pick(MODELS);

	// What the server must show for the list and the detail: the latest non-null value
	// among workflow.created / workflow.updated, and the newest plan's name and status.
	const expected = {
		name,
		agent: finalAgent,
		sandbox: finalSandbox,
		image: finalImage ?? createdImage,
		status: finalStatus,
	};
	agentSet.add(createdAgent).add(finalAgent);
	sandboxSet.add(createdSandbox).add(finalSandbox);

	const steps = Array.from({ length: stepCount }, (_, k) => ({
		id: `s${k + 1}`,
		description: `Step ${k + 1}: ${pick(VERBS)} ${pick(TARGETS)} for ${name}.`,
		acceptance: longText(260),
		pipelineId: `pipe-${pad(between(1, 40), 2)}`,
		pipelineName: `Pipeline ${pad(between(1, 40), 2)}`,
		startFraction: 0.1 + (0.8 * k) / stepCount,
		doneFraction: 0.1 + (0.8 * (k + 0.8)) / stepCount,
		retried: rand() < 0.15,
		judged: rand() < 0.3,
		noted: rand() < 0.05,
	}));
	const lastStep = stepCount - 1;
	const stepState = (k, fraction) => {
		const s = steps[k];
		if (finalStatus === "failed" && k === lastStep && fraction >= s.startFraction) return "failed";
		if (fraction >= s.doneFraction) return "done";
		if (fraction >= s.startFraction) return "running";
		return "pending";
	};

	// Lifecycle first (the workflow is created, planned, then runs).
	store(instance, "workflow.created", workflowId, null, at(0), {
		name,
		agent: createdAgent,
		sandbox: createdSandbox,
		...(createdImage ? { image: createdImage } : {}),
	});
	store(instance, "workflow.status_changed", workflowId, null, at(0.0001), { from: "draft", to: "running" });
	store(instance, "workflow.updated", workflowId, null, at(0.1), {
		name,
		agent: finalAgent,
		sandbox: finalSandbox,
		...(finalImage ? { image: finalImage } : {}),
		recovery_model: finalRecovery,
	});
	steps.forEach((s, k) => {
		store(instance, "step.added", workflowId, null, at(0.05 + 0.001 * k), { step_id: s.id, order_index: k, description: s.description, kind: "command" });
	});
	steps.forEach((s, k) => {
		store(instance, "step.started", workflowId, null, at(s.startFraction), { step_id: s.id, order_index: k });
		if (s.retried) {
			store(instance, "step.failed", workflowId, null, at(s.startFraction + 0.002), { step_id: s.id, order_index: k, error: "exit code 1" });
			store(instance, "step.started", workflowId, null, at(s.startFraction + 0.004), { step_id: s.id, order_index: k });
		}
		if (!(finalStatus !== "completed" && k === lastStep)) {
			store(instance, "step.done", workflowId, null, at(s.doneFraction), { step_id: s.id, order_index: k });
		}
		if (s.judged) store(instance, "step.judged", workflowId, null, at(s.doneFraction + 0.001), { step_id: s.id, order_index: k, verdict: "pass", reason: "output matches the acceptance criteria" });
		if (s.noted) store(instance, "step.note.added", workflowId, null, at(s.doneFraction + 0.002), { step_id: s.id, note_id: `note-${pad(w + 1, 4)}-${k}`, content: longText(80), theme: "neutral", source: "operator" });
	});

	// Usage: two sessions, cumulative snapshots; optionally a standalone step with another agent.
	for (const session of ["A", "B"]) {
		let input = between(1000, 5000);
		let output = between(100, 500);
		for (let i = 0; i < 3; i += 1) {
			input += between(2000, 20000);
			output += between(100, 1500);
			store(instance, "usage.snapshot", workflowId, `sess-${pad(w + 1, 4)}-${session}`, at(0.3 + 0.2 * i), {
				input_tokens: input,
				output_tokens: output,
				model: "claude-sonnet-5-5",
				cache_read: input >> 1,
				cache_creation: input >> 3,
			});
		}
	}
	if (rand() < 0.5) {
		store(instance, "usage.snapshot", workflowId, `sa-${pad(w + 1, 4)}`, at(0.5), {
			standalone: true,
			agent: "codex",
			model: "gpt-x",
			input_tokens: between(100, 900),
			output_tokens: between(10, 200),
		});
	}

	// Plan history: one snapshot per step of progress, every one kept (pre-retention).
	const planName = name;
	const planDoc = (j) => {
		const fraction = (j + 1) / planCount;
		const status = j === planCount - 1 ? finalStatus : j === 0 ? "draft" : "running";
		return {
			name: planName,
			status,
			status_manual: false,
			recovery_model: finalRecovery,
			steps: [
				{ step_id: "ctx", order_index: -1, kind: "context", description: "Conversation context", status: "done" },
				...steps.map((s, k) => ({
					step_id: s.id,
					order_index: k,
					kind: "command",
					description: s.description,
					acceptance_criteria: s.acceptance,
					pipeline_id: s.pipelineId,
					pipeline_name: s.pipelineName,
					status: stepState(k, fraction),
					retry_budget: 2,
					recover_on_failure: true,
					max_recoveries: 2,
					recovery_count: 0,
					selected: true,
					subagent: false,
				})),
			],
		};
	};
	for (let j = 0; j < planCount; j += 1) {
		store(instance, "workflow.plan", workflowId, null, at((j + 1) / planCount), planDoc(j));
	}
	store(instance, "workflow.status_changed", workflowId, null, at(1), { from: "running", to: finalStatus });

	planCounts.push(planCount);
	if (sampledWorkflows.length < 10 && w % 42 === 0) {
		sampledWorkflows.push({
			workflowId,
			instanceId: instance.id,
			name: expected.name,
			agent: expected.agent,
			sandbox: expected.sandbox,
			image: expected.image,
			status: expected.status,
			planCount,
			stepIds: steps.map((s) => s.id),
		});
	}
}

// Heartbeats: every 5 minutes per instance over the whole history window.
const heartbeatsPerInstance = Math.floor(historyMs / HEARTBEAT_EVERY_MS);
for (const instance of instances) {
	for (let k = 0; k < heartbeatsPerInstance; k += 1) {
		store(instance, "heartbeat", null, null, iso(k * HEARTBEAT_EVERY_MS), { seq: k, uptime_s: 3600 + k * 300, hub_version: instance.version, load_1m: Number((0.2 + (k % 17) / 20).toFixed(2)), memory_mb: 380 + (k % 90), active_workflows: k % 4, queued_steps: k % 3, sandbox: "docker" });
	}
}
handle.exec("COMMIT");

handle.exec(`UPDATE instances SET events_count = (SELECT COUNT(*) FROM events WHERE events.instance_id = instances.instance_id), last_seen_at = '${iso(0)}'`);
handle.exec("PRAGMA wal_checkpoint(TRUNCATE)");
const eventTotal = [...kindCounts.values()].reduce((a, b) => a + b, 0);
const byKind = Object.fromEntries([...kindCounts.entries()].sort((a, b) => b[1] - a[1]));
const planTotal = kindCounts.get("workflow.plan") ?? 0;
db.closeOrgDb(db.DEFAULT_ORG_ID);

// --- Manifest and summary ----------------------------------------------------

const sizeBytes = fs.statSync(dbPath).size;
const elapsedS = (performance.now() - started) / 1000;
const manifest = {
	generatedBy: "QA/dashboard-load/make-db.mjs",
	seed: SEED,
	runAt: new Date(runAt).toISOString(),
	dbPath,
	controlPath,
	counts: {
		events: eventTotal,
		workflows: WORKFLOW_COUNT,
		instances: INSTANCE_COUNT,
		plans: planTotal,
		heartbeats: kindCounts.get("heartbeat") ?? 0,
		usageSnapshots: kindCounts.get("usage.snapshot") ?? 0,
		byKind,
	},
	totalEvents: eventTotal,
	totalInstances: INSTANCE_COUNT,
	workflowCount: WORKFLOW_COUNT,
	instanceIds: instances.map((i) => i.id),
	agents: [...agentSet].sort(),
	sandboxes: [...sandboxSet].sort(),
	plansPerWorkflow: { min: Math.min(...planCounts), max: Math.max(...planCounts), avg: Number((planCounts.reduce((a, b) => a + b, 0) / planCounts.length).toFixed(1)) },
	planByteShare: Number((planBytes / totalBytes).toFixed(3)),
	heartbeats: { perInstance: heartbeatsPerInstance, everyMinutes: HEARTBEAT_EVERY_MS / 60_000, windowDays: HISTORY_DAYS, oldest: iso(historyMs), newest: iso(0) },
	sampled: sampledWorkflows,
	sizeBytes,
	buildSeconds: Number(elapsedS.toFixed(1)),
};
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(
	`make-db: ${dbPath} — events=${eventTotal}, workflows=${WORKFLOW_COUNT}, instances=${INSTANCE_COUNT}, plans=${planTotal}, ` +
		`heartbeats=${kindCounts.get("heartbeat")}, size=${(sizeBytes / 1048576).toFixed(1)} MB, plan-share=${(planBytes / totalBytes * 100).toFixed(1)}%, ` +
		`built in ${elapsedS.toFixed(1)} s; manifest ${manifestPath}`,
);
process.exit(0);
