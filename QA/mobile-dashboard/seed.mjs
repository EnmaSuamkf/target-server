#!/usr/bin/env node
/**
 * QA seed for the mobile dashboard workflow (cases M1–M13).
 *
 * Seeds a THROWAWAY target-server on http://127.0.0.1:8990 through its own
 * HTTP API only (no database access), then reads everything back and prints
 * one `PASS <check>` / `FAIL <check>: <reason>` line per check. It writes
 * QA/mobile-dashboard/seed-results.json and exits 0 only when every check
 * passed (1 on any failure, 2 when it refuses to run).
 *
 * Every record is named with the `QA-` prefix plus a unique run suffix, so
 * re-running against a reused /tmp database never collides with an earlier
 * run. Only Node ≥ 24 built-ins are used.
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 node QA/mobile-dashboard/seed.mjs
 *
 * The server is expected to run with the QA environment of the workflow:
 * TARGET_INGEST_TOKEN=qa-ingest-8990, TARGET_SEED_ADMIN_PASSWORD=qa-admin-8990,
 * TARGET_MAIL_TRANSPORT=file (mail lands in <repo>/.mail-outbox/).
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// --- Safety: one host only -------------------------------------------------

const REQUIRED_BASE = "http://127.0.0.1:8990";
const BASE = process.env.QA_BASE_URL;
if (BASE !== REQUIRED_BASE) {
	console.error(
		`seed.mjs: refusing to run — QA_BASE_URL must be exactly ${REQUIRED_BASE} (got ${JSON.stringify(BASE ?? null)}). ` +
			"This script only ever talks to the throwaway QA server.",
	);
	process.exit(2);
}
const ALLOWED_ORIGIN = new URL(REQUIRED_BASE).origin;

const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = "qa-admin-8990";
const INGEST_TOKEN = "qa-ingest-8990";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
// The server's file mail transport writes to <cwd>/.mail-outbox; the QA pipelines start it from the repo root.
const OUTBOX = join(REPO_ROOT, ".mail-outbox");
const RESULTS_PATH = join(HERE, "seed-results.json");
// Outside the repo on purpose: the sync client token is a secret, even for a throwaway server.
const CLIENT_TOKEN_PATH = "/tmp/target-server-mobile-8990-qa-client.json";

const SUFFIX = Date.now().toString(36);
const RUN_STARTED = new Date().toISOString();

// --- Results ----------------------------------------------------------------

const results = {
	suffix: SUFFIX,
	startedAt: RUN_STARTED,
	finishedAt: null,
	baseUrl: REQUIRED_BASE,
	created: {},
	credentials: {},
	invites: {},
	checks: [],
	requests: [],
	notes: [],
};

function check(name, ok, reason = "") {
	results.checks.push({ name, ok: Boolean(ok), reason: ok ? null : reason || "failed" });
	if (ok) console.log(`PASS ${name}`);
	else console.log(`FAIL ${name}: ${reason || "failed"}`);
}

function note(text) {
	results.notes.push(text);
	console.log(`# ${text}`);
}

// --- HTTP -------------------------------------------------------------------

/** A cookie jar per identity (admin, the M3 invitee), so one sign-in never replaces another. */
function makeJar() {
	return new Map();
}

function summarize(body) {
	if (body == null) return null;
	if (typeof body !== "object") return String(body).slice(0, 200);
	const out = {};
	for (const [k, v] of Object.entries(body)) {
		if (/password|token|secret/i.test(k)) out[k] = "[redacted]";
		else if (Array.isArray(v)) out[k] = `[${v.length} items]`;
		else if (v && typeof v === "object") out[k] = `{${Object.keys(v).slice(0, 8).join(", ")}}`;
		else out[k] = typeof v === "string" ? v.slice(0, 120) : v;
	}
	return out;
}

/**
 * One request to the QA server. `auth` is a cookie jar, `{ bearer }`, or null.
 * Refuses any URL whose origin is not the QA server.
 */
async function api(method, path, { body, auth = null, label = null } = {}) {
	const url = new URL(path, REQUIRED_BASE);
	if (url.origin !== ALLOWED_ORIGIN) throw new Error(`refusing to call ${url.origin}`);
	const headers = { accept: "application/json" };
	if (body !== undefined) headers["content-type"] = "application/json";
	if (auth instanceof Map && auth.size > 0) headers.cookie = [...auth].map(([k, v]) => `${k}=${v}`).join("; ");
	else if (auth && typeof auth === "object" && "bearer" in auth) headers.authorization = `Bearer ${auth.bearer}`;
	const started = Date.now();
	let res;
	try {
		res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
	} catch (err) {
		results.requests.push({ label, method, path: url.pathname, status: null, ms: Date.now() - started, error: String(err?.message ?? err) });
		return { status: 0, body: null, error: String(err?.cause?.code ?? err?.message ?? err) };
	}
	if (auth instanceof Map) {
		for (const raw of res.headers.getSetCookie?.() ?? []) {
			const [pair] = raw.split(";");
			const eq = pair.indexOf("=");
			if (eq > 0) auth.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
		}
	}
	const text = await res.text();
	let parsed = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = text.slice(0, 200);
	}
	results.requests.push({
		label,
		method,
		path: url.pathname + url.search,
		status: res.status,
		ms: Date.now() - started,
		request: body === undefined ? null : summarize(body),
		response: summarize(parsed),
	});
	return { status: res.status, body: parsed };
}

function errText(r) {
	if (r.error) return `request failed (${r.error})`;
	const b = r.body;
	const detail = b && typeof b === "object" ? JSON.stringify(b.errors ?? b.error ?? b).slice(0, 200) : String(b ?? "").slice(0, 200);
	return `HTTP ${r.status} ${detail}`;
}

// --- Mail outbox ------------------------------------------------------------

/** The newest .eml in the outbox addressed to `email`, as { file, text } or null. */
function newestMailTo(email, notBefore) {
	if (!existsSync(OUTBOX)) return null;
	const files = readdirSync(OUTBOX)
		.filter((f) => f.endsWith(".eml"))
		.map((f) => ({ f, path: join(OUTBOX, f), mtime: statSync(join(OUTBOX, f)).mtimeMs }))
		.filter((x) => x.mtime >= notBefore - 1000)
		.sort((a, b) => b.mtime - a.mtime);
	for (const { f, path } of files) {
		const text = readFileSync(path, "utf8");
		const to = /^To:\s*(.+)$/im.exec(text)?.[1]?.trim().toLowerCase();
		if (to === email.toLowerCase()) return { file: f, text };
	}
	return null;
}

function setupLinkFrom(text) {
	const m = /(https?:\/\/[^\s"'<>]*\/setup\?token=([0-9a-f]{64}))/i.exec(text ?? "");
	return m ? { url: m[1], token: m[2] } : null;
}

// --- Activity data (POST /ingest) --------------------------------------------

const AGENT = "claude";
const MODEL = `QA-model-${SUFFIX}`;
const INSTANCES = [
	{ id: `QA-inst-alpha-${SUFFIX}`, user: `QA-user-alpha-${SUFFIX}`, version: "0.9.0-qa" },
	{ id: `QA-inst-beta-${SUFFIX}`, user: `QA-user-beta-${SUFFIX}`, version: "0.8.4-qa" },
];

const LONG_NAME = `QA-long-${SUFFIX} — mobile dashboard regression run with a deliberately long workflow name that must wrap cleanly on a 390px card`;

/**
 * The QA workflows: status, step count, instance, and whether they carry the
 * conversation snapshot / notes. Statuses cover running, failed, completed,
 * waiting, draft and paused; one name is over 80 characters and one plan has
 * six steps so the canvas has content.
 */
const WORKFLOW_SPECS = [
	{ key: "canvas", name: `QA-canvas-${SUFFIX} release pipeline`, status: "running", steps: 6, inst: 0, sandbox: "docker", notes: true, conversation: true },
	{ key: "failed", name: `QA-failed-${SUFFIX} nightly checks`, status: "failed", steps: 3, inst: 0, sandbox: "host" },
	{ key: "completed", name: `QA-completed-${SUFFIX} docs refresh`, status: "completed", steps: 3, inst: 1, sandbox: "docker" },
	{ key: "waiting", name: `QA-waiting-${SUFFIX} manual review`, status: "waiting", steps: 3, inst: 1, sandbox: "host" },
	{ key: "draft", name: `QA-draft-${SUFFIX} planned work`, status: "draft", steps: 2, inst: 0, sandbox: "docker" },
	{ key: "paused", name: `QA-paused-${SUFFIX} data migration`, status: "paused", steps: 3, inst: 1, sandbox: "docker" },
	{ key: "long", name: LONG_NAME, status: "completed", steps: 2, inst: 0, sandbox: "host" },
];

/** Per-step status inside a plan, given the workflow status and the step index. */
function stepStatus(wfStatus, i, total) {
	switch (wfStatus) {
		case "completed":
			return "done";
		case "running":
			return i < 2 ? "done" : i === 2 ? "running" : "pending";
		case "failed":
			return i === 0 ? "done" : i === 1 ? "failed" : "pending";
		case "waiting":
			return i === 0 ? "done" : i === 1 ? "waiting" : "pending";
		case "paused":
			return i === 0 ? "done" : "pending";
		default:
			return i < total ? "pending" : "pending";
	}
}

function buildWorkflowEvents(spec, now) {
	const wfId = randomUUID();
	const sessionId = `QA-session-${spec.key}-${SUFFIX}`;
	const ev = (kind, data, extra = {}) => ({
		id: `QA-ev-${spec.key}-${kind}-${randomUUID()}`,
		kind,
		workflow_id: wfId,
		created_at: now,
		data,
		...extra,
	});
	const steps = Array.from({ length: spec.steps }, (_, i) => ({
		step_id: `QA-step-${spec.key}-${i + 1}-${SUFFIX}`,
		order_index: i,
		description: `QA step ${i + 1} of ${spec.name.slice(0, 40)}: ${["prepare the workspace", "run the checks", "review the diff", "write the report", "open the pull request", "notify the operator"][i % 6]}`,
		acceptance_criteria: i % 2 === 0 ? `QA criterion ${i + 1}: the result is verified and logged.` : undefined,
		status: stepStatus(spec.status, i, spec.steps),
		use_subagent: i % 3 === 2,
		manual_review: spec.status === "waiting" && i === 1,
		max_retries: 2,
		retry_count: 0,
	}));
	const events = [
		ev("workflow.created", { name: spec.name, agent: AGENT, sandbox: spec.sandbox, ...(spec.sandbox === "docker" ? { image: "node:24-bookworm" } : {}) }),
	];
	for (const s of steps) events.push(ev("step.added", { step_id: s.step_id, order_index: s.order_index, description: s.description }));
	// Lifecycle events matching each step's state.
	for (const s of steps) {
		if (s.status === "pending") continue;
		events.push(ev("step.started", { step_id: s.step_id, order_index: s.order_index }));
		if (s.status === "done") events.push(ev("step.done", { step_id: s.step_id, order_index: s.order_index, duration_ms: 42_000 + s.order_index * 1000 }));
		if (s.status === "failed") events.push(ev("step.failed", { step_id: s.step_id, order_index: s.order_index, error: "QA: the checks reported 2 failures" }));
		if (s.status === "waiting") events.push(ev("step.waiting", { step_id: s.step_id, order_index: s.order_index, reason: "manual_review" }));
	}
	if (spec.status !== "draft") {
		events.push(ev("workflow.status_changed", { from: "draft", to: spec.status }));
		events.push(
			ev(
				"usage.snapshot",
				{
					input_tokens: 120_000 + spec.steps * 15_000,
					input_tokens_uncached: 4_000 + spec.steps * 300,
					cache_creation: 20_000,
					cache_read: 96_000 + spec.steps * 14_700,
					output_tokens: 8_000 + spec.steps * 900,
					context_tokens: 61_000,
					context_window: 200_000,
					model: MODEL,
					turns: 10 + spec.steps,
					step_id: steps[0].step_id,
				},
				{ session_id: sessionId },
			),
		);
	}
	// The plan snapshot: the dashboard's source for the status and the canvas.
	events.push(ev("workflow.plan", { name: spec.name, status: spec.status, steps: steps.map((s) => JSON.parse(JSON.stringify(s))) }));
	if (spec.conversation) {
		events.push(
			ev("conversation.snapshot", {
				mode: "full",
				turns: 4,
				text: `QA conversation for ${spec.name}: the agent prepared the workspace, ran the checks and is reviewing the diff.`,
			}),
		);
	}
	if (spec.notes) {
		events.push(ev("step.note.added", { step_id: steps[0].step_id, note_id: `QA-note-1-${SUFFIX}`, theme: "success", content: `QA note: workspace ready (${SUFFIX}).` }));
		events.push(ev("step.note.added", { step_id: steps[1].step_id, note_id: `QA-note-2-${SUFFIX}`, theme: "warning", content: "QA note: two flaky checks were retried once — keep an eye on them." }));
		events.push(ev("step.note.added", { step_id: steps[2].step_id, note_id: `QA-note-3-${SUFFIX}`, theme: "neutral", content: "QA note: reviewing the diff now." }));
	}
	return { wfId, spec, steps, events };
}

// --- Main -------------------------------------------------------------------

async function main() {
	const admin = makeJar();

	// Reachability first: a dead server should say so, not fail ten checks with ECONNREFUSED.
	const health = await api("GET", "/health", { label: "health" });
	if (health.status !== 200) {
		check("login", false, `QA server not reachable at ${REQUIRED_BASE}: ${errText(health)}`);
		return;
	}

	// 1. Sign in as the throwaway admin.
	const login = await api("POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD }, auth: admin, label: "admin login" });
	let loggedIn = login.status === 200 && login.body?.user?.email === ADMIN_EMAIL;
	if (login.status === 200 && login.body?.selectOrg && Array.isArray(login.body.organizations) && login.body.organizations[0]) {
		const pick = await api("POST", "/api/auth/select-org", {
			body: { org_id: login.body.organizations[0].id, token: login.body.selectToken },
			auth: admin,
			label: "admin select org",
		});
		loggedIn = pick.status === 200;
	}
	check("login", loggedIn, errText(login));
	if (!loggedIn) return;

	// A QA role for the invitees (activity read, so M3 lands on a populated dashboard).
	const roleName = `QA-viewer-${SUFFIX}`;
	const role = await api("POST", "/api/auth/roles", {
		body: { name: roleName, permissions: ["activity.read"] },
		auth: admin,
		label: "create QA role",
	});
	let roleId = role.status === 201 ? role.body?.role?.id : null;
	if (!roleId) {
		note(`could not create role ${roleName} (${errText(role)}); invitees get the "none" role`);
		roleId = "none";
	} else {
		results.created.role = { id: roleId, name: roleName };
	}

	// 2. Activity data through POST /ingest, one batch per instance.
	const now = new Date().toISOString();
	const built = WORKFLOW_SPECS.map((spec) => buildWorkflowEvents(spec, now));
	const ingestResults = [];
	for (const [i, inst] of INSTANCES.entries()) {
		const mine = built.filter((b) => b.spec.inst === i);
		const events = [
			{ id: `QA-ev-heartbeat-${inst.id}-${randomUUID()}`, kind: "heartbeat", created_at: now, data: { uptime_s: 3600 + i * 60 } },
			...mine.flatMap((b) => b.events),
		];
		const batch = {
			batch_id: `QA-batch-${inst.id}-${randomUUID()}`,
			instance_id: inst.id,
			version: inst.version,
			schema_version: 1,
			sent_at: now,
			user: { display_name: inst.user },
			events,
		};
		const r = await api("POST", "/ingest", { body: batch, auth: { bearer: INGEST_TOKEN }, label: `ingest ${inst.id}` });
		ingestResults.push({ inst, sent: events.length, r });
	}
	const ingestOk = ingestResults.every(({ sent, r }) => r.status === 200 && Array.isArray(r.body?.accepted) && r.body.accepted.length === sent && (r.body.rejected ?? []).length === 0);
	check(
		"ingest",
		ingestOk,
		ingestResults
			.filter(({ sent, r }) => !(r.status === 200 && r.body?.accepted?.length === sent && (r.body.rejected ?? []).length === 0))
			.map(({ inst, sent, r }) => `${inst.id}: sent ${sent}, ${errText(r)}`)
			.join("; "),
	);
	results.created.instances = INSTANCES.map((i) => ({ id: i.id, user: i.user, version: i.version }));
	results.created.workflows = built.map((b) => ({ id: b.wfId, name: b.spec.name, status: b.spec.status, steps: b.steps.length, instance: INSTANCES[b.spec.inst].id }));

	// 3. Agent Resources through the catalog API.
	const template = await api("POST", "/api/templates", {
		body: {
			name: `QA-template-${SUFFIX}`,
			tags: ["qa"],
			steps: [
				{ description: "QA template step 1: prepare the workspace", acceptanceCriteria: "The workspace builds." },
				{ description: "QA template step 2: run the checks and report", acceptanceCriteria: "Every check passes." },
				{ description: "QA template step 3: summarise the result", notes: [{ content: "QA template note", theme: "neutral" }] },
			],
		},
		auth: admin,
		label: "create template",
	});
	const templateId = template.status === 201 ? template.body?.template?.id : null;
	if (templateId) results.created.template = { id: templateId, name: `QA-template-${SUFFIX}` };

	const pipelineName = `QA-pipeline-${SUFFIX}`;
	const pipeline = await api("POST", "/api/pipelines", {
		body: {
			source: `name: ${pipelineName}\ndescription: QA throwaway pipeline for the mobile dashboard checks.\ninputs:\n  package:\n    default: ui\nsteps:\n  - name: Install\n    env:\n      PACKAGE: \${{ inputs.package }}\n    run: echo install "$PACKAGE"\n  - name: Test\n    run: echo test\n`,
			tags: ["qa"],
		},
		auth: admin,
		label: "create pipeline",
	});
	const pipelineId = pipeline.status === 201 ? pipeline.body?.pipeline?.id : null;
	if (pipelineId) results.created.pipeline = { id: pipelineId, name: pipelineName };

	// The other catalog panels (optional extras: reported, not part of the pass/fail set).
	const tcp = await api("POST", "/api/tcps", {
		body: { name: `QA-tcp-${SUFFIX}`, tags: ["qa"], tools: [{ name: "qa_lookup", description: "QA lookup tool", requestTemplate: "GET https://example.com/qa/{{query}}", inputs: [{ name: "query", placeholder: "{{query}}", required: true }] }] },
		auth: admin,
		label: "create tcp pack",
	});
	if (tcp.status === 201) results.created.tcp = { id: tcp.body?.tcp?.id ?? null, name: `QA-tcp-${SUFFIX}` };
	else note(`TCP pack not created: ${errText(tcp)}`);
	const resourceSet = await api("POST", "/api/resource-sets", {
		body: { name: `QA-resources-${SUFFIX}`, tags: ["qa"], resources: [{ name: `QA-doc-${SUFFIX}`, kind: "doc", description: "QA reference doc", content: "# QA\nThrowaway resource for the mobile dashboard checks.\n" }] },
		auth: admin,
		label: "create resource set",
	});
	if (resourceSet.status === 201) results.created.resourceSet = { id: resourceSet.body?.resourceSet?.id ?? null, name: `QA-resources-${SUFFIX}` };
	else note(`resource set not created: ${errText(resourceSet)}`);
	// A price for the QA model, so workflow cards and KPIs show a cost (delete it at the end of QA).
	const pricing = await api("POST", "/api/settings/pricing", {
		body: { agent: AGENT, model: MODEL, inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.3, cacheWritePerMtok: 3.75 },
		auth: admin,
		label: "create pricing rule",
	});
	if (pricing.status === 201) results.created.pricingRule = { id: pricing.body?.rule?.id ?? null, agent: AGENT, model: MODEL };
	else note(`pricing rule not created: ${errText(pricing)}`);

	// 4. Users: M3 completes its invite (password set), M1 stays pending.
	async function invite(localPart) {
		// example.test is the first choice; the server's email validator only accepts IANA TLDs, so fall back to example.com (reserved, and mail never leaves the file outbox).
		for (const domain of ["example.test", "example.com"]) {
			const email = `${localPart}@${domain}`;
			const notBefore = Date.now();
			const r = await api("POST", "/api/auth/users", {
				body: { email, role_id: roleId, activation: { password: true, google: false } },
				auth: admin,
				label: `invite ${email}`,
			});
			if (r.status === 201) return { email, r, notBefore };
			const emailRejected = r.status === 422 && JSON.stringify(r.body ?? {}).includes('"email"');
			if (!emailRejected) return { email, r, notBefore };
			note(`server rejected ${email} (${errText(r)}); retrying with the next domain`);
		}
		return { email: null, r: { status: 422, body: { error: "no accepted email domain" } }, notBefore: Date.now() };
	}

	const m3 = await invite(`qa-m3-${SUFFIX}`);
	const m3Password = `QA-pass-${SUFFIX}-1`;
	let m3Set = false;
	let m3Reason = "";
	if (m3.r.status === 201) {
		const mail = newestMailTo(m3.email, m3.notBefore);
		let link = mail ? setupLinkFrom(mail.text) : null;
		let source = mail ? `outbox ${mail.file}` : null;
		if (!link && m3.r.body?.invite?.setupUrl) {
			link = setupLinkFrom(m3.r.body.invite.setupUrl);
			source = "invite response (no matching outbox file)";
		}
		if (link) {
			const m3Jar = makeJar();
			const setup = await api("POST", "/api/auth/setup", { body: { token: link.token, password: m3Password }, auth: m3Jar, label: "M3 set password" });
			m3Set = setup.status === 200 && setup.body?.user?.email === m3.email;
			if (!m3Set) m3Reason = errText(setup);
			results.invites.m3 = { email: m3.email, linkSource: source, completed: m3Set };
		} else {
			m3Reason = `no setup link found for ${m3.email} in ${OUTBOX}`;
		}
	} else {
		m3Reason = `invite failed: ${errText(m3.r)}`;
	}
	results.credentials.m3 = { email: m3.email, password: m3Password, note: "throwaway QA account in the /tmp database only" };

	const m1 = await invite(`qa-m1-${SUFFIX}`);
	let m1Url = null;
	if (m1.r.status === 201) {
		const mail = newestMailTo(m1.email, m1.notBefore);
		const link = mail ? setupLinkFrom(mail.text) : null;
		m1Url = link?.url ?? m1.r.body?.invite?.setupUrl ?? null;
		results.invites.m1 = { email: m1.email, inviteUrl: m1Url, linkSource: link ? `outbox ${mail.file}` : "invite response", outbox: OUTBOX };
	}

	// 5. Remote control: a fake hub registers (legacy token mode), heartbeats, and gets a remote workflow.
	const clientName = `QA-client-${SUFFIX}`;
	const capabilities = {
		commands: ["workflow.create", "workflow.delete", "workflow.rename", "workflow.set_context", "workflow.start", "workflow.pause", "workflow.resume", "step.add", "step.edit", "step.remove", "step.move", "step.run"],
		max_batch_events: 200,
		runners: [{ id: "claude", installed: true }, { id: "free-code", installed: true }],
	};
	const register = await api("POST", "/api/sync/register", {
		body: { name: clientName, display_name: clientName, instance_id: INSTANCES[0].id, version: "0.9.0-qa", capabilities },
		label: "sync register",
	});
	const clientId = register.status === 201 ? register.body?.client_id : null;
	const clientToken = register.status === 201 ? register.body?.client_token : null;
	let heartbeatOk = false;
	if (clientId && clientToken) {
		// QA needs this throwaway client's token to keep it online (the dashboard lists only clients that
		// heartbeated in the last ~30 s). It goes to /tmp, never into the repo or seed-results.json.
		writeFileSync(CLIENT_TOKEN_PATH, `${JSON.stringify({ suffix: SUFFIX, clientId, clientName, token: clientToken }, null, 2)}\n`, { mode: 0o600 });
		results.created.syncClient = { id: clientId, name: clientName, tokenFile: CLIENT_TOKEN_PATH };
		const hb = await api("POST", "/api/sync/heartbeat", {
			body: { status: "idle", capabilities, version: "0.9.0-qa", instance_id: INSTANCES[0].id, sent_at: new Date().toISOString() },
			auth: { bearer: clientToken },
			label: "sync heartbeat",
		});
		heartbeatOk = hb.status === 200 && hb.body?.ok === true;
		if (!heartbeatOk) note(`heartbeat failed: ${errText(hb)}`);
	}

	const remoteName = `QA-remote-${SUFFIX}`;
	let remoteId = null;
	let remoteCreate = null;
	if (clientId) {
		remoteCreate = await api("POST", "/api/sync/remote-workflows", {
			body: {
				client_id: clientId,
				name: remoteName,
				agent: "claude",
				conversation_context: `QA remote workflow for the mobile dashboard checks (${SUFFIX}).`,
				steps: [
					{ description: "QA remote step 1: check out the branch", acceptance_criteria: "The branch is up to date." },
					{ description: "QA remote step 2: run the tests", acceptance_criteria: "All tests pass.", max_retries: 1 },
				],
			},
			auth: admin,
			label: "create remote workflow",
		});
		remoteId = remoteCreate.status === 201 ? remoteCreate.body?.remote_workflow?.id : null;
		if (remoteId) results.created.remoteWorkflow = { id: remoteId, name: remoteName, clientId };
	}

	// --- Read everything back -------------------------------------------------

	const list = await api("GET", "/api/workflows?limit=200", { auth: admin, label: "list workflows" });
	const rows = Array.isArray(list.body?.workflows) ? list.body.workflows : [];
	const ours = rows.filter((w) => built.some((b) => b.wfId === w.workflowId));
	const wantStatuses = ["running", "failed", "completed", "waiting", "draft"];
	const statusMismatch = built
		.map((b) => ({ b, row: ours.find((w) => w.workflowId === b.wfId) }))
		.filter(({ b, row }) => !row || row.status !== b.spec.status || row.name !== b.spec.name)
		.map(({ b, row }) => `${b.spec.key}: ${row ? `status ${row.status}, name ${row.name === b.spec.name ? "ok" : "differs"}` : "missing"}`);
	const missingStatuses = wantStatuses.filter((s) => !ours.some((w) => w.status === s));
	check(
		"workflows listed with their statuses",
		list.status === 200 && ours.length >= 6 && statusMismatch.length === 0 && missingStatuses.length === 0,
		list.status !== 200 ? errText(list) : `listed ${ours.length}/${built.length}; ${[...statusMismatch, ...missingStatuses.map((s) => `no ${s} workflow`)].join("; ")}`,
	);

	const longRow = ours.find((w) => typeof w.name === "string" && w.name.length > 80);
	check("long name", Boolean(longRow), `no listed QA workflow name over 80 characters (expected ${LONG_NAME.length})`);

	const canvas = built.find((b) => b.spec.key === "canvas");
	const detail = await api("GET", `/api/workflows/${canvas.wfId}`, { auth: admin, label: "canvas workflow detail" });
	const dSteps = Array.isArray(detail.body?.steps) ? detail.body.steps : [];
	const noteCount = dSteps.reduce((n, s) => n + (Array.isArray(s.notes) ? s.notes.length : 0), 0);
	const sessions = detail.body?.usage?.sessions ?? [];
	const dEvents = Array.isArray(detail.body?.events) ? detail.body.events : [];
	const hasConversation = dEvents.some((e) => e.kind === "conversation.snapshot");
	check(
		"plan with ≥5 steps",
		detail.status === 200 && detail.body?.workflow?.hasPlan === true && dSteps.length >= 5 && noteCount >= 1 && sessions.length >= 1 && hasConversation,
		detail.status !== 200
			? errText(detail)
			: `steps ${dSteps.length}, hasPlan ${detail.body?.workflow?.hasPlan}, notes ${noteCount}, usage sessions ${sessions.length}, conversation snapshot ${hasConversation}`,
	);
	results.created.canvasWorkflow = { id: canvas.wfId, name: canvas.spec.name, steps: dSteps.length, notes: noteCount };

	const instances = await api("GET", "/api/instances", { auth: admin, label: "list instances" });
	const instRows = Array.isArray(instances.body?.instances) ? instances.body.instances : [];
	const missingInst = INSTANCES.filter((i) => !instRows.some((r) => r.instanceId === i.id));
	check("instances", instances.status === 200 && missingInst.length === 0, instances.status !== 200 ? errText(instances) : `missing ${missingInst.map((i) => i.id).join(", ")}`);

	const users = await api("GET", "/api/auth/users", { auth: admin, label: "list users" });
	const userRows = Array.isArray(users.body?.users) ? users.body.users : [];
	const m3Row = m3.email ? userRows.find((u) => u.email === m3.email) : null;
	const m1Row = m1.email ? userRows.find((u) => u.email === m1.email) : null;
	check("users invited", users.status === 200 && Boolean(m3Row) && Boolean(m1Row), users.status !== 200 ? errText(users) : `m3 ${m3Row ? "listed" : `missing (${errText(m3.r)})`}, m1 ${m1Row ? "listed" : `missing (${errText(m1.r)})`}`);
	check("M3 password set", m3Set && m3Row?.status === "active", m3Reason || `m3 status ${m3Row?.status ?? "unknown"}`);
	check("M1 invite pending", Boolean(m1Row) && m1Row.status === "pending" && typeof m1Url === "string" && /\/setup\?token=[0-9a-f]{64}$/.test(m1Url), `m1 status ${m1Row?.status ?? "missing"}, invite url ${m1Url ? "recorded" : "missing"}`);

	const templates = await api("GET", "/api/templates", { auth: admin, label: "list templates" });
	const tRow = (templates.body?.templates ?? []).find((t) => t.id === templateId || t.name === `QA-template-${SUFFIX}`);
	check("template", template.status === 201 && Boolean(tRow) && (tRow.steps?.length ?? 0) >= 2, template.status !== 201 ? errText(template) : `listed ${Boolean(tRow)}, steps ${tRow?.steps?.length ?? 0}`);

	const pipelines = await api("GET", "/api/pipelines", { auth: admin, label: "list pipelines" });
	const pRow = (pipelines.body?.pipelines ?? []).find((p) => p.id === pipelineId || p.name === pipelineName);
	check("pipeline", pipeline.status === 201 && Boolean(pRow), pipeline.status !== 201 ? errText(pipeline) : "created but not listed");

	const clients = await api("GET", "/api/sync/clients", { auth: admin, label: "list sync clients" });
	const cRow = (clients.body?.clients ?? []).find((c) => c.id === clientId);
	check(
		"sync client",
		Boolean(clientId) && heartbeatOk && Boolean(cRow) && cRow.name === clientName,
		!clientId ? `register failed: ${errText(register)}` : !heartbeatOk ? "heartbeat failed" : cRow ? `listed with name ${cRow.name}` : `not listed (${errText(clients)})`,
	);

	const remotes = await api("GET", "/api/sync/remote-workflows", { auth: admin, label: "list remote workflows" });
	const rRow = (remotes.body?.remote_workflows ?? []).find((r) => r.id === remoteId);
	const rDetail = remoteId ? await api("GET", `/api/sync/remote-workflows/${remoteId}`, { auth: admin, label: "remote workflow detail" }) : null;
	const rSteps = Array.isArray(rDetail?.body?.steps) ? rDetail.body.steps.length : (rRow?.step_count ?? 0);
	check(
		"remote workflow",
		Boolean(rRow) && rRow.name === remoteName && rRow.client_id === clientId && rSteps >= 2,
		!remoteCreate ? "no sync client to attach it to" : !remoteId ? errText(remoteCreate) : `listed ${Boolean(rRow)}, steps ${rSteps}`,
	);
}

let crashed = null;
try {
	await main();
} catch (err) {
	crashed = err;
	check("seed script", false, `crashed: ${err?.stack ?? err}`);
}

results.finishedAt = new Date().toISOString();
const failed = results.checks.filter((c) => !c.ok);
results.passed = failed.length === 0 && results.checks.length > 0;
try {
	mkdirSync(HERE, { recursive: true });
	writeFileSync(RESULTS_PATH, `${JSON.stringify(results, null, 2)}\n`, "utf8");
	console.log(`# wrote ${RESULTS_PATH}`);
} catch (err) {
	console.log(`FAIL results file: ${err?.message ?? err}`);
	process.exit(1);
}
console.log(`# ${results.checks.length - failed.length}/${results.checks.length} checks passed (suffix ${SUFFIX})`);
process.exit(results.passed && !crashed ? 0 : 1);
