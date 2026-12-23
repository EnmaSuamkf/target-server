/**
 * Request validation — single source of truth (joi on the server only).
 */
import Joi from "joi";
import { effortProblem } from "./efforts.mjs";
import { isUnknownStepKind, STEP_KINDS, unknownStepKindMessage } from "./standalone.mjs";

const EMAIL = Joi.string()
	.trim()
	.lowercase()
	.max(254)
	.email({ minDomainSegments: 2, tlds: { allow: true } })
	.required();

const PASSWORD = Joi.string().min(12).max(200).required();
const TOKEN = Joi.string().hex().length(64).required();

const USER_CREATE_ACTIVATION = Joi.object({
	password: Joi.boolean().default(false),
	google: Joi.boolean().default(false),
}).custom((value, helpers) => {
	if (value.password || value.google) return value;
	return helpers.error("any.custom", { message: "At least one activation method must be enabled" });
});

const STRING = Joi.string().trim().min(1);
const OPTIONAL_STRING = Joi.string().trim().allow("");
const STEP_KEY = Joi.string().trim().min(1);
const ISO_TIME = Joi.string().isoDate();
const DEVICE_ID = Joi.string().trim().min(1).max(200);
const DEVICE_PUBLIC_KEY = Joi.object({
	algorithm: Joi.string().valid("ed25519").required(),
	value: Joi.string().trim().min(32).max(1000).required(),
});

const TEMPLATE_STEP_NOTE = Joi.object({
	id: OPTIONAL_STRING.optional(),
	content: STRING.required(),
	theme: Joi.string().valid("warning", "success", "neutral").optional(),
});

// Failure recovery (the hub's docs/failure-recovery.md): the per-step toggle and
// its budget. The hub refuses anything but a boolean and an integer ≥ 0, so these
// are strict: "true" or "2" would be a value the server accepted and the hub did not.
const RECOVER_ON_FAILURE = Joi.boolean().strict();
const MAX_RECOVERIES = Joi.number().integer().min(0).strict();
// The model a workflow's Failure recovery runs with; blank or null = none.
const RECOVERY_MODEL = Joi.string().trim().max(200).allow("", null);

// An effort level (efforts.mjs): blank or null = the CLI's own default. The level is
// checked against the runner the same object names under `runnerKey`, when it names
// one; without it, any level that some runner has passes. Blank becomes null, so
// an edit that clears the effort and one that leaves it alone are never confused.
// Every effort error is code `effort` with its own message, so a route can tell it
// from the other errors of its body (the template catalog answers it with 400).
const EFFORT_MAX_LENGTH = 40;
const EFFORT_MESSAGES = { effort: "{#message}" };
const effortValue = (runnerKey) =>
	Joi.any()
		.messages(EFFORT_MESSAGES)
		.custom((value, helpers) => {
			if (value === null) return null;
			if (typeof value !== "string") return helpers.error("effort", { message: "effort must be text" });
			const level = value.trim();
			if (level === "") return null;
			if (level.length > EFFORT_MAX_LENGTH) {
				return helpers.error("effort", { message: `effort must be at most ${EFFORT_MAX_LENGTH} characters` });
			}
			const runner = helpers.state.ancestors[0]?.[runnerKey];
			const problem = effortProblem(typeof runner === "string" ? runner.trim() : null, level);
			return problem === null ? level : helpers.error("effort", { message: problem });
		});
// Failure recovery's effort: the workflow's own, so it is checked against the agent the
// request names. A standalone step's effort is checked against its own runner.
const RECOVERY_EFFORT = effortValue("agent");

// Standalone steps (standalone.mjs): the settings a step may have of its
// own. Null = inherited from the workflow. The hub has the last word on each of
// them: these lists only answer a value that could never be right at once.
const STANDALONE_RUNNER = Joi.string().valid("claude", "free-code", "cursor", "copilot", "codex").allow(null);
const STANDALONE_MODEL = Joi.string().trim().min(1).max(200).allow(null);
const STANDALONE_PERMISSION_MODE = Joi.string()
	.valid("readOnly", "acceptEdits", "auto", "manual", "dontAsk", "plan", "bypassPermissions")
	.allow(null);
const STANDALONE_SANDBOX = Joi.string().valid("host", "docker").allow(null);
// The hub refuses one of the four on a step of any other kind.
const NOT_STANDALONE = Joi.valid(null).messages({ "any.only": "only a standalone step has this setting" });
// The effort is refused on a step of any other kind too, but blank is no effort at all.
const NOT_STANDALONE_EFFORT = Joi.any()
	.messages(EFFORT_MESSAGES)
	.custom((value, helpers) =>
		value === null || value === "" ? null : helpers.error("effort", { message: "only a standalone step has this setting" }),
	);
// A step's kind, refused by name when this server does not have it.
const STEP_KIND = Joi.any()
	.custom((kind, helpers) => (isUnknownStepKind(kind) ? helpers.error("unknown_step_kind") : kind))
	.messages({ unknown_step_kind: `unknown step kind {:#value} (this server has: ${STEP_KINDS.join(", ")})` });
// A step of a create with steps: an agent step or a standalone one. It carries no
// pipeline, so a command step is refused instead of becoming an agent step.
const CREATE_STEP_KIND = Joi.string()
	.valid("task", "standalone")
	.messages({ "any.only": 'a step given with a create is of kind "task" or "standalone"' });
// A standalone step never has a subagent, whatever the caller's form sends.
const USE_SUBAGENT = Joi.boolean().when("kind", {
	is: "standalone",
	then: Joi.boolean()
		.custom(() => false)
		.default(false),
});
/** The four wire settings of a step that is ADDED: without `kind: "standalone"` it has none. */
const ofStandaloneStep = (schema) => Joi.when("kind", { is: "standalone", then: schema, otherwise: NOT_STANDALONE });
const ADDED_STANDALONE_SETTINGS = {
	standalone_runner: ofStandaloneStep(STANDALONE_RUNNER),
	standalone_model: ofStandaloneStep(STANDALONE_MODEL),
	standalone_permission_mode: ofStandaloneStep(STANDALONE_PERMISSION_MODE),
	standalone_sandbox: ofStandaloneStep(STANDALONE_SANDBOX),
	standalone_effort: Joi.when("kind", { is: "standalone", then: effortValue("standalone_runner"), otherwise: NOT_STANDALONE_EFFORT }),
};
/** The same for an EDIT, where leaving `kind` out keeps the step's own, which may be standalone. */
const unlessOtherKind = (schema) =>
	Joi.when("kind", { is: Joi.valid("task", "command").required(), then: NOT_STANDALONE, otherwise: schema });
const EDITED_STANDALONE_SETTINGS = {
	standalone_runner: unlessOtherKind(STANDALONE_RUNNER),
	standalone_model: unlessOtherKind(STANDALONE_MODEL),
	standalone_permission_mode: unlessOtherKind(STANDALONE_PERMISSION_MODE),
	standalone_sandbox: unlessOtherKind(STANDALONE_SANDBOX),
	standalone_effort: Joi.when("kind", {
		is: Joi.valid("task", "command").required(),
		then: NOT_STANDALONE_EFFORT,
		otherwise: effortValue("standalone_runner"),
	}),
};

const STEP_DEF = Joi.object({
	step_key: STEP_KEY.required(),
	kind: CREATE_STEP_KIND.optional(),
	...ADDED_STANDALONE_SETTINGS,
	description: STRING.required(),
	acceptance_criteria: OPTIONAL_STRING.optional(),
	manual_review: Joi.boolean().optional(),
	use_subagent: USE_SUBAGENT,
	max_retries: Joi.number().integer().min(0).optional(),
	retry_interval_seconds: Joi.number().integer().min(0).optional(),
	order_index: Joi.number().integer().min(0).optional(),
	recover_on_failure: RECOVER_ON_FAILURE.optional(),
	max_recoveries: MAX_RECOVERIES.optional(),
});
// A step given with a server-side remote create: queued as one step.add each.
const REMOTE_CREATE_STEP = Joi.object({
	kind: CREATE_STEP_KIND.optional(),
	...ADDED_STANDALONE_SETTINGS,
	description: STRING.required(),
	acceptance_criteria: OPTIONAL_STRING.optional(),
	manual_review: Joi.boolean().optional(),
	use_subagent: USE_SUBAGENT,
	max_retries: Joi.number().integer().min(0).optional(),
	retry_interval_seconds: Joi.number().integer().min(0).optional(),
	recover_on_failure: RECOVER_ON_FAILURE.optional(),
	max_recoveries: MAX_RECOVERIES.optional(),
});
const TCP_SELECTION = Joi.object({
	tcpId: STRING.optional(),
	mtpId: STRING.optional(),
	toolNames: Joi.array().items(STRING).allow(null).optional(),
}).or("tcpId", "mtpId");
const RESOURCE_SELECTION = Joi.object({
	resourceSetId: STRING.optional(),
	skillSetId: STRING.optional(),
	resourceNames: Joi.array().items(STRING).allow(null).optional(),
	skillNames: Joi.array().items(STRING).allow(null).optional(),
}).or("resourceSetId", "skillSetId");

// --- Schedules (mirror of hub/schedule.ts validateSchedule) -------------
//
// The hub re-validates every schedule it receives and acks the command failed
// when it disagrees, so these rules must match hub/schedule.ts exactly: a
// schedule the server accepts but the hub refuses is a series that silently
// never arms.

const SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const SCHEDULE_AT_RE = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/;

let supportedTimeZones = null;

/**
 * Same rule as the hub's isValidTimeZone: in Intl's canonical list, or accepted
 * by Intl AND reported back verbatim. The second clause admits what a browser
 * legitimately reports but the list leaves out ("UTC", links such as
 * "Asia/Calcutta"), while rejecting what Intl merely tolerates (wrong case,
 * "GMT" mapped to "UTC").
 */
export function isValidTimeZone(tz) {
	if (typeof tz !== "string" || !tz) return false;
	supportedTimeZones ??= new Set(Intl.supportedValuesOf("timeZone"));
	if (supportedTimeZones.has(tz)) return true;
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone === tz;
	} catch {
		return false;
	}
}

/** "YYYY-MM-DDTHH:mm" naming a calendar date that exists (not 2026-02-30). */
function isValidLocalDateTime(at) {
	const match = SCHEDULE_AT_RE.exec(at);
	if (!match) return false;
	const [y, m, d] = match.slice(1, 4).map(Number);
	const check = new Date(Date.UTC(y, m - 1, d));
	return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

const SCHEDULE_TIME = Joi.string().pattern(SCHEDULE_TIME_RE).messages({
	"string.pattern.base": "time must be HH:mm (00:00–23:59)",
});
const SCHEDULE_AT = Joi.string()
	.custom((value, helpers) => (isValidLocalDateTime(value) ? value : helpers.error("schedule.at")))
	.messages({ "schedule.at": "at must be a valid local date and time, YYYY-MM-DDTHH:mm" });
// Strict so "1" isn't converted into 1: the hub checks Number.isInteger.
const SCHEDULE_DAYS = Joi.array()
	.items(Joi.number().integer().min(0).max(6).strict())
	.min(1)
	.unique()
	.messages({
		"array.min": "days must list at least one day of the week",
		"array.unique": "days must not repeat",
		"number.base": "days must be integers from 0 (Sunday) to 6 (Saturday)",
		"number.integer": "days must be integers from 0 (Sunday) to 6 (Saturday)",
		"number.min": "days must be integers from 0 (Sunday) to 6 (Saturday)",
		"number.max": "days must be integers from 0 (Sunday) to 6 (Saturday)",
	});

export const SCHEDULE_KINDS = ["once", "daily", "weekly"];

/**
 * once {at} | daily {time} | weekly {days, time}. Keys belonging to another kind
 * are refused rather than stripped; with an unknown kind only `kind` is
 * reported, as the hub does.
 */
const byKind = (schemas) =>
	Joi.when("kind", {
		switch: SCHEDULE_KINDS.map((kind) => ({ is: kind, then: schemas[kind] ?? Joi.forbidden() })),
		otherwise: Joi.any(),
	});

export const SCHEDULE_SPEC = Joi.object({
	kind: Joi.string()
		.valid(...SCHEDULE_KINDS)
		.required()
		.messages({ "any.only": 'kind must be "once", "daily" or "weekly"' }),
	at: byKind({ once: SCHEDULE_AT.required() }),
	time: byKind({ daily: SCHEDULE_TIME.required(), weekly: SCHEDULE_TIME.required() }),
	days: byKind({ weekly: SCHEDULE_DAYS.required() }),
});

export const SCHEDULE_TIMEZONE = Joi.string()
	.custom((value, helpers) => (isValidTimeZone(value) ? value : helpers.error("schedule.timezone")))
	.messages({ "schedule.timezone": "timezone must be a valid IANA time zone (e.g. Europe/Madrid)" });

/** Operator-facing schedule body: create-with-schedule and PUT …/schedule (a full replace). */
const REMOTE_SCHEDULE = Joi.object({
	spec: SCHEDULE_SPEC.required(),
	timezone: SCHEDULE_TIMEZONE.required(),
	include_previous: Joi.boolean().default(true),
});

export const COMMAND_TYPES = [
	"workflow.create",
	"workflow.delete",
	"workflow.rename",
	"workflow.set_context",
	"workflow.start",
	"workflow.pause",
	"workflow.resume",
	"workflow.restart",
	"workflow.quota_recheck",
	"workflow.set_selection",
	"workflow.set_status",
	"step.add",
	"step.edit",
	"step.remove",
	"step.move",
	"step.run",
	"step.abort",
	"step.continue",
	"step.set_status",
	"workflow.create_with_steps",
	"workflow.apply_template",
	"template.upsert",
	"template.delete",
	"tcp-tool.upsert",
	"tcp-tool.delete",
	"resource-set.upsert",
	"resource-set.delete",
	"workflow.set_schedule",
	"workflow.cancel_schedule",
];

export const EVENT_TYPES = [
	"client.heartbeat",
	"command.ack",
	"workflow.created",
	"workflow.status_changed",
	"step.status_changed",
	"step.result",
	"workflow.completed",
	"workflow.failed",
	"template.upserted",
	"template.deleted",
	"tcp-tool.upserted",
	"tcp-tool.deleted",
	"resource-set.upserted",
	"resource-set.deleted",
	"schedule.instance_created",
	"workflow.schedule_changed",
	"schedule.run_missed",
	"schedule.run_skipped",
	"workflow.archived",
	"workflow.unarchived",
];

const RESOURCE_CAPABILITIES = Joi.object({
	version: Joi.number().integer().valid(2).required(),
	templates: Joi.boolean().default(false),
	tcp_tools: Joi.boolean().default(false),
	resource_sets: Joi.boolean().default(false),
	// A hub that runs pipelines (docs/pipelines.md). Without it the server sends
	// no pipeline and no command step. Listed here, or Joi would strip it on
	// register and the gate would never open.
	pipelines: Joi.boolean().default(false),
}).optional();

const CAPABILITIES = Joi.object({
	commands: Joi.array()
		.items(Joi.string().valid(...COMMAND_TYPES))
		.optional(),
	max_batch_events: Joi.number().integer().min(1).max(1000).optional(),
	// The step kinds the hub runs. A hub from before standalone steps sends none.
	// A kind this server does not know is not an error: it only never sends one.
	step_kinds: Joi.array().items(Joi.string()).optional(),
	resources: RESOURCE_CAPABILITIES,
}).unknown(true);

const COMMAND_PAYLOADS = {
	"command.workflow.create": Joi.object({
		name: STRING.required(),
		workdir: OPTIONAL_STRING.optional(),
		agent: OPTIONAL_STRING.optional(),
		sandbox: OPTIONAL_STRING.optional(),
		recovery_model: RECOVERY_MODEL.optional(),
		recovery_effort: RECOVERY_EFFORT.optional(),
	}),
	"command.workflow.delete": Joi.object({
		force: Joi.boolean().optional(),
	}).default({}),
	"command.workflow.rename": Joi.object({
		name: STRING.required(),
	}),
	"command.workflow.set_context": Joi.object({
		conversation_context: STRING.required(),
	}),
	"command.workflow.start": Joi.object({
		step_keys: Joi.array().items(STEP_KEY).optional(),
	}).default({}),
	"command.workflow.pause": Joi.object({}).max(0).default({}),
	// Recheck a quota wait now (contract row S3): no payload; the hub answers { resumed, quota_wait }.
	// The same payload shape as workflow.resume (contract row S3): an optional step_keys list, which the
	// hub's recheck does not run steps with. The recheck is per workflow.
	"command.workflow.quota_recheck": Joi.object({
		step_keys: Joi.array().items(STEP_KEY).optional(),
	}).default({}),
	"command.workflow.resume": Joi.object({
		step_keys: Joi.array().items(STEP_KEY).optional(),
	}).default({}),
	"command.workflow.restart": Joi.object({
		preserve_context: Joi.boolean().optional(),
		step_keys: Joi.array().items(STEP_KEY).optional(),
	}).default({}),
	"command.workflow.set_selection": Joi.object({
		tcp_selections: Joi.array().items(TCP_SELECTION).optional(),
		resource_selections: Joi.array().items(RESOURCE_SELECTION).optional(),
	}).min(1),
	"command.workflow.set_status": Joi.object({
		status: STRING.required(),
	}),
	"command.step.add": Joi.object({
		step_key: STEP_KEY.required(),
		description: STRING.required(),
		acceptance_criteria: OPTIONAL_STRING.optional(),
		manual_review: Joi.boolean().optional(),
		use_subagent: USE_SUBAGENT,
		max_retries: Joi.number().integer().min(0).optional(),
		retry_interval_seconds: Joi.number().integer().min(0).optional(),
		order_index: Joi.number().integer().min(0).optional(),
		notes: Joi.array().items(TEMPLATE_STEP_NOTE).optional(),
		// A step that is not an agent step. Without these keys Joi would strip
		// `kind` and the hub would create an agent step, so they are listed here.
		kind: STEP_KIND.optional(),
		...ADDED_STANDALONE_SETTINGS,
		// A command step (docs/pipelines.md).
		pipeline_id: STRING.optional(),
		pipeline_inputs: Joi.object().pattern(Joi.string(), Joi.string().allow("")).optional(),
		// A command step's branch agents (the hub's docs/pipelines.md, "Branch agents").
		on_success_task: Joi.string().allow("", null).optional(),
		on_failure_task: Joi.string().allow("", null).optional(),
		recover_on_failure: RECOVER_ON_FAILURE.optional(),
		max_recoveries: MAX_RECOVERIES.optional(),
	}),
	"command.step.edit": Joi.object({
		step_key: STEP_KEY.required(),
		// The hub changes a step's kind only when the edit names another one, and
		// keeps each of the four settings the edit leaves out.
		kind: STEP_KIND.optional(),
		...EDITED_STANDALONE_SETTINGS,
		description: OPTIONAL_STRING.optional(),
		acceptance_criteria: OPTIONAL_STRING.optional(),
		manual_review: Joi.boolean().optional(),
		use_subagent: USE_SUBAGENT,
		max_retries: Joi.number().integer().min(0).optional(),
		retry_interval_seconds: Joi.number().integer().min(0).optional(),
		on_success_task: Joi.string().allow("", null).optional(),
		on_failure_task: Joi.string().allow("", null).optional(),
		// Omitted = not sent, so the hub keeps the step's stored values.
		recover_on_failure: RECOVER_ON_FAILURE.optional(),
		max_recoveries: MAX_RECOVERIES.optional(),
	}).min(2),
	"command.step.remove": Joi.object({
		step_key: STEP_KEY.required(),
	}),
	"command.step.move": Joi.object({
		step_key: STEP_KEY.required(),
		to_index: Joi.number().integer().min(0).required(),
	}),
	"command.step.run": Joi.object({
		step_key: STEP_KEY.required(),
	}),
	"command.step.abort": Joi.object({
		step_key: STEP_KEY.required(),
	}),
	"command.step.continue": Joi.object({
		step_key: STEP_KEY.required(),
		note: OPTIONAL_STRING.optional(),
	}),
	"command.step.set_status": Joi.object({
		step_key: STEP_KEY.required(),
		status: STRING.required(),
	}),
	"command.workflow.create_with_steps": Joi.object({
		name: STRING.required(),
		workdir: OPTIONAL_STRING.optional(),
		conversation_context: OPTIONAL_STRING.optional(),
		steps: Joi.array().items(STEP_DEF).min(1).required(),
	}),
	"command.workflow.apply_template": Joi.object({
		template_id: STRING.required(),
		name: OPTIONAL_STRING.optional(),
		workdir: OPTIONAL_STRING.optional(),
		variables: Joi.object().optional(),
	}),
	"command.template.upsert": Joi.object({
		resource: Joi.object({ id: STRING.required(), name: STRING.required(), data: Joi.object().unknown(true).default({}) }).required(),
	}),
	"command.template.delete": Joi.object({ resource_id: STRING.required() }),
	"command.tcp-tool.upsert": Joi.object({
		resource: Joi.object({ id: STRING.required(), name: STRING.required(), data: Joi.object().unknown(true).default({}) }).required(),
	}),
	"command.tcp-tool.delete": Joi.object({ resource_id: STRING.required() }),
	"command.resource-set.upsert": Joi.object({
		resource: Joi.object({ id: STRING.required(), name: STRING.required(), data: Joi.object().unknown(true).default({}) }).required(),
	}),
	"command.resource-set.delete": Joi.object({ resource_id: STRING.required() }),
	// Schedule commands address the series, not a workflow (D17).
	"command.workflow.set_schedule": Joi.object({
		series_id: STRING.required(),
		spec: SCHEDULE_SPEC.required(),
		timezone: SCHEDULE_TIMEZONE.required(),
		include_previous: Joi.boolean().strict().optional(),
	}),
	"command.workflow.cancel_schedule": Joi.object({
		series_id: STRING.required(),
	}),
};

/** Any object, unknown keys kept even under `stripUnknown`. */
const PERMISSIVE_EVENT_PAYLOAD = Joi.object().unknown(true);

const EVENT_PAYLOADS = {
	"event.client.heartbeat": Joi.object({
		status: Joi.string().valid("idle", "busy").required(),
		active_remote_ids: Joi.array().items(STRING).optional(),
	}),
	"event.command.ack": Joi.object({
		command_id: STRING.required(),
		status: Joi.string().valid("acked", "failed").required(),
		error: Joi.object().optional(),
	}),
	"event.workflow.created": Joi.object({
		name: STRING.required(),
		origin: Joi.string().valid("local", "remote").required(),
		workdir: OPTIONAL_STRING.optional(),
	}),
	"event.workflow.status_changed": Joi.object({
		from: OPTIONAL_STRING.optional(),
		to: STRING.required(),
	}),
	"event.step.status_changed": Joi.object({
		step_key: STEP_KEY.required(),
		local_step_id: OPTIONAL_STRING.optional(),
		from: OPTIONAL_STRING.optional(),
		to: STRING.required(),
	}),
	"event.step.result": Joi.object({
		step_key: STEP_KEY.required(),
		local_step_id: OPTIONAL_STRING.optional(),
		outcome: STRING.required(),
		summary: OPTIONAL_STRING.optional(),
		usage: Joi.object().optional(),
	}),
	"event.workflow.completed": Joi.object({
		final_status: STRING.required(),
		step_count: Joi.number().integer().min(0).optional(),
	}),
	"event.workflow.failed": Joi.object({
		reason: STRING.required(),
		failed_step_key: OPTIONAL_STRING.optional(),
		error: Joi.object().optional(),
	}),
	"event.template.upserted": Joi.object({ resource: Joi.object({ id: STRING.required(), name: STRING.required(), data: Joi.object().unknown(true).default({}) }).required() }),
	"event.template.deleted": Joi.object({ resource_id: STRING.required() }),
	"event.tcp-tool.upserted": Joi.object({ resource: Joi.object({ id: STRING.required(), name: STRING.required(), data: Joi.object().unknown(true).default({}) }).required() }),
	"event.tcp-tool.deleted": Joi.object({ resource_id: STRING.required() }),
	"event.resource-set.upserted": Joi.object({ resource: Joi.object({ id: STRING.required(), name: STRING.required(), data: Joi.object().unknown(true).default({}) }).required() }),
	"event.resource-set.deleted": Joi.object({ resource_id: STRING.required() }),
	// Schedule series / archive events (D20) stay permissive at the batch level:
	// a schema failure here would 400 the WHOLE batch and stall all sync, while
	// db.mjs judges each one on its own (schedule.instance_created is refused
	// per event with a reason; the mirrors ignore what they can't use).
	"event.schedule.instance_created": PERMISSIVE_EVENT_PAYLOAD,
	"event.workflow.schedule_changed": PERMISSIVE_EVENT_PAYLOAD,
	"event.schedule.run_missed": PERMISSIVE_EVENT_PAYLOAD,
	"event.schedule.run_skipped": PERMISSIVE_EVENT_PAYLOAD,
	"event.workflow.archived": PERMISSIVE_EVENT_PAYLOAD,
	"event.workflow.unarchived": PERMISSIVE_EVENT_PAYLOAD,
};

const SYNC_EVENT_ITEM = Joi.object({
	id: STRING.required(),
	type: Joi.string()
		.valid(...EVENT_TYPES)
		.required(),
	remote_id: OPTIONAL_STRING.optional(),
	payload: Joi.object().default({}),
	created_at: ISO_TIME.optional(),
});

const TAGS = Joi.array().items(Joi.string().trim().allow(""));
const SYNC_ROLE_IDS = Joi.array().items(Joi.string().trim().min(1)).optional();
// A template step is an agent step, a standalone step (standalone.mjs) or a command
// step, which runs a pipeline on the hub with no agent (docs/pipelines.md). Its
// `kind` alone says which of the three schemas reads it (templateStep): the agent
// schema would match any step with a description and quietly strip what it does not
// know, so a step of another kind must never reach it. A command step's description
// is optional: the template save fills it from the pipeline's name.
const TEMPLATE_STEP_COMMAND = Joi.object({
	kind: Joi.string().valid("command").required(),
	pipelineId: STRING.required(),
	pipelineInputs: Joi.object().pattern(Joi.string(), Joi.string().allow("")).optional(),
	description: OPTIONAL_STRING.optional(),
	// The hub re-runs the whole pipeline on a failure while retries last.
	maxRetries: Joi.number().integer().min(0).optional(),
	retryIntervalSeconds: Joi.number().integer().min(0).optional(),
	// The branch agents: a task each, no criteria, no judge. Blank or null = none.
	onSuccessTask: Joi.string().allow("", null).optional(),
	onFailureTask: Joi.string().allow("", null).optional(),
	recoverOnFailure: RECOVER_ON_FAILURE.optional(),
	maxRecoveries: MAX_RECOVERIES.optional(),
	// Refused, not stripped: a command step has no effort (blank is none).
	standaloneEffort: NOT_STANDALONE_EFFORT.optional(),
});
const TEMPLATE_STEP_AGENT = Joi.object({
	kind: STEP_KIND.optional(),
	description: STRING.required(),
	acceptanceCriteria: OPTIONAL_STRING.allow(null).optional(),
	manualReview: Joi.boolean().optional(),
	useSubagent: Joi.boolean().optional(),
	maxRetries: Joi.number().integer().min(0).optional(),
	retryIntervalSeconds: Joi.number().integer().min(0).optional(),
	recoverOnFailure: RECOVER_ON_FAILURE.optional(),
	maxRecoveries: MAX_RECOVERIES.optional(),
	notes: Joi.array().items(TEMPLATE_STEP_NOTE).optional(),
	// Refused on an agent step, as on a command step.
	standaloneEffort: NOT_STANDALONE_EFFORT.optional(),
});
// An agent step with four settings of its own, and no subagent: `useSubagent` may
// come along in a bundle, and the save makes it false.
const TEMPLATE_STEP_STANDALONE = TEMPLATE_STEP_AGENT.keys({
	kind: Joi.string().valid("standalone").required(),
	standaloneRunner: STANDALONE_RUNNER.optional(),
	standaloneModel: STANDALONE_MODEL.optional(),
	standalonePermissionMode: STANDALONE_PERMISSION_MODE.optional(),
	standaloneSandbox: STANDALONE_SANDBOX.optional(),
	standaloneEffort: effortValue("standaloneRunner").optional(),
});
const templateStep = (command) =>
	Joi.alternatives().conditional(Joi.ref(".kind"), {
		switch: [
			{ is: "command", then: command },
			{ is: "standalone", then: TEMPLATE_STEP_STANDALONE },
		],
		otherwise: TEMPLATE_STEP_AGENT,
	});
const TEMPLATE_STEP = templateStep(TEMPLATE_STEP_COMMAND);
const TEMPLATE_CREATE = Joi.object({
	name: STRING.required(),
	tags: TAGS.optional(),
	steps: Joi.array().items(TEMPLATE_STEP).optional(),
	tcpIds: Joi.array().items(STRING).optional(),
	tcpSelections: Joi.array().items(TCP_SELECTION).optional(),
	resourceSelections: Joi.array().items(RESOURCE_SELECTION).optional(),
	syncRoleIds: SYNC_ROLE_IDS,
});
const TEMPLATE_UPDATE = Joi.object({
	name: STRING.optional(),
	tags: TAGS.optional(),
	steps: Joi.array().items(TEMPLATE_STEP).optional(),
	tcpIds: Joi.array().items(STRING).optional(),
	tcpSelections: Joi.array().items(TCP_SELECTION).optional(),
	resourceSelections: Joi.array().items(RESOURCE_SELECTION).optional(),
	syncRoleIds: SYNC_ROLE_IDS,
});
// The version of the template bundle envelope this server writes and reads
// (docs/pipelines.md, "Templates"). The same number as the Target hub's
// TEMPLATE_BUNDLE_SCHEMA_VERSION: 2 adds `pipelines[]` and `pipelineRef`.
export const TEMPLATE_BUNDLE_SCHEMA_VERSION = 2;

// The steps of a bundle, as the import reads them. A command step names its pipeline
// by `pipelineRef` (version 2) or `pipelineId` (version 1), or by neither when the
// exporter could not bind it, so both keys are optional here. The plain create
// schema (TEMPLATE_CREATE) still requires `pipelineId`. Joi strips the keys a hub
// step carries and this schema does not name (`acceptanceCriteria`, `notes`,
// `pipelineInputs: null` on an agent step, ...), so they never fail the import. An
// unbound command step from a hub has `pipelineInputs: null` too, so null is
// allowed here.
const TEMPLATE_IMPORT_STEP_COMMAND = TEMPLATE_STEP_COMMAND.fork(["pipelineId"], (schema) =>
	schema.optional().allow("", null),
).keys({
	pipelineRef: Joi.string().allow("", null).optional(),
	pipelineInputs: Joi.object().pattern(Joi.string(), Joi.string().allow("")).allow(null).optional(),
});
const TEMPLATE_IMPORT_STEP = templateStep(TEMPLATE_IMPORT_STEP_COMMAND);
const TEMPLATE_IMPORT_CREATE = TEMPLATE_CREATE.keys({
	steps: Joi.array().items(TEMPLATE_IMPORT_STEP).optional(),
});
// A pipeline embedded in a version 2 bundle. Its `name` and `sourceHash` are
// informational: the import takes the name from the YAML and recomputes the hash.
const TEMPLATE_BUNDLE_PIPELINE = Joi.object({
	ref: STRING.required(),
	name: OPTIONAL_STRING.optional(),
	tags: TAGS.optional(),
	source: Joi.string().allow("").required(),
	sourceHash: OPTIONAL_STRING.optional(),
});
const TEMPLATE_IMPORT_SHAPE = Joi.alternatives().try(
	Joi.object({
		kind: Joi.string().valid("target.templates").required(),
		schemaVersion: Joi.number().integer().min(1).max(TEMPLATE_BUNDLE_SCHEMA_VERSION).optional(),
		exportedAt: OPTIONAL_STRING.optional(),
		pipelines: Joi.array().items(TEMPLATE_BUNDLE_PIPELINE).optional(),
		templates: Joi.array().items(TEMPLATE_IMPORT_CREATE).min(1).required(),
	}),
	TEMPLATE_IMPORT_CREATE,
	Joi.array().items(TEMPLATE_IMPORT_CREATE).min(1),
);
function isNewerTemplateBundle(input) {
	return (
		input !== null &&
		typeof input === "object" &&
		!Array.isArray(input) &&
		input.kind === "target.templates" &&
		typeof input.schemaVersion === "number" &&
		input.schemaVersion > TEMPLATE_BUNDLE_SCHEMA_VERSION
	);
}
/**
 * The first step, in any of the shapes a bundle can have, whose kind this server
 * does not have: `{ path, message }`, or null.
 */
function unknownKindInBundle(input) {
	const enveloped = Array.isArray(input?.templates);
	const templates = enveloped ? input.templates : Array.isArray(input) ? input : [input];
	for (const [i, template] of templates.entries()) {
		const steps = Array.isArray(template?.steps) ? template.steps : [];
		const j = steps.findIndex((step) => isUnknownStepKind(step?.kind));
		if (j === -1) continue;
		return {
			path: [...(enveloped ? ["templates", i] : Array.isArray(input) ? [i] : []), "steps", j, "kind"],
			message: `template ${JSON.stringify(template.name ?? "")}, step ${j + 1}: ${unknownStepKindMessage(steps[j].kind)}`,
		};
	}
	return null;
}
/**
 * The details of every template of a bundle, when one of them has an effort error. The
 * template schema judges each one, since the bundle's alternatives report only that none
 * matched. Empty when none has one.
 */
function effortDetailsInBundle(input, options) {
	const enveloped = Array.isArray(input?.templates);
	const templates = enveloped ? input.templates : Array.isArray(input) ? input : [input];
	const details = [];
	for (const [i, template] of templates.entries()) {
		const { error } = TEMPLATE_IMPORT_CREATE.validate(template, options);
		const prefix = enveloped ? ["templates", i] : Array.isArray(input) ? [i] : [];
		for (const detail of error?.details ?? []) details.push({ ...detail, path: [...prefix, ...detail.path] });
	}
	return details.some((detail) => detail.type === "effort") ? details : [];
}

// The import blueprint. A bundle from a NEWER version is refused by name, before its
// shape is read, with the hub's code (`unsupported_schema_version`), and so is a step
// of a kind this server does not have (`unknown_step_kind`). Joi answers both with a
// generic `alternatives.match`, and cannot put a check in front of its
// alternatives, so this wrapper gives `validate()` the same `{ value, error }` result
// that Joi would. Every other input goes through the shape schema unchanged.
const TEMPLATE_IMPORT = {
	validate(input, options) {
		if (isNewerTemplateBundle(input)) {
			return {
				value: input,
				error: {
					details: [
						{
							path: ["schemaVersion"],
							type: "unsupported_schema_version",
							message: "unsupported_schema_version",
						},
					],
				},
			};
		}
		const unknown = unknownKindInBundle(input);
		if (unknown) return { value: input, error: { details: [{ ...unknown, type: "unknown_step_kind" }] } };
		const shaped = TEMPLATE_IMPORT_SHAPE.validate(input, options);
		if (!shaped.error) return shaped;
		const effort = effortDetailsInBundle(input, options);
		return effort.length > 0 ? { value: input, error: { details: effort } } : shaped;
	},
};

const TCP_TOOL_INPUT = Joi.object({
	name: STRING.required(),
	placeholder: STRING.required(),
	description: OPTIONAL_STRING.optional(),
	required: Joi.boolean().optional(),
});
const TCP_TOOL = Joi.object({
	name: STRING.required(),
	description: OPTIONAL_STRING.optional(),
	requestTemplate: STRING.required(),
	inputs: Joi.array().items(TCP_TOOL_INPUT).optional(),
	tokens: Joi.object().pattern(Joi.string(), Joi.string().allow("")).optional(),
});
const TCP_CREATE = Joi.object({
	name: STRING.required(),
	tags: TAGS.optional(),
	tools: Joi.array().items(TCP_TOOL).optional(),
	syncRoleIds: SYNC_ROLE_IDS,
});
const TCP_UPDATE = Joi.object({
	name: STRING.optional(),
	tags: TAGS.optional(),
	tools: Joi.array().items(TCP_TOOL).optional(),
	syncRoleIds: SYNC_ROLE_IDS,
});
const TCP_IMPORT = Joi.alternatives()
	.try(
		Joi.object({
			kind: Joi.string().valid("target.tcps").required(),
			schemaVersion: Joi.number().integer().min(1).optional(),
			exportedAt: OPTIONAL_STRING.optional(),
			tcps: Joi.array().items(TCP_CREATE).min(1).required(),
		}),
		TCP_CREATE,
		Joi.array().items(TCP_CREATE).min(1),
	)
	.required();

// Pipelines (docs/pipelines.md). The YAML is validated by pipeline-yaml.mjs at
// save time, not here: a bad document must come back as 400 invalid_pipeline
// with line numbers, which a Joi error cannot carry. So `source` is only
// required to be text (empty text is reported by the parser, too).
const PIPELINE_CREATE = Joi.object({
	source: Joi.string().allow("").required(),
	tags: TAGS.optional(),
	syncRoleIds: SYNC_ROLE_IDS,
});
const PIPELINE_UPDATE = Joi.object({
	source: Joi.string().allow("").optional(),
	tags: TAGS.optional(),
	syncRoleIds: SYNC_ROLE_IDS,
});
const PIPELINE_IMPORT = Joi.alternatives()
	.try(
		Joi.object({
			kind: Joi.string().valid("target.pipelines").required(),
			schemaVersion: Joi.number().integer().min(1).optional(),
			exportedAt: OPTIONAL_STRING.optional(),
			pipelines: Joi.array().items(PIPELINE_CREATE).min(1).required(),
		}),
		PIPELINE_CREATE,
		Joi.array().items(PIPELINE_CREATE).min(1),
	)
	.required();

function rejectDotDot(value, helpers) {
	if (String(value).includes("..")) return helpers.error("any.invalid");
	return value;
}
const RESOURCE_FILE = Joi.object({
	path: STRING.required().custom(rejectDotDot),
	content: Joi.string().allow("").required(),
});
const RESOURCE = Joi.object({
	name: STRING.required(),
	description: OPTIONAL_STRING.optional(),
	kind: Joi.string().valid("skill", "agent", "doc").optional(),
	entryFile: OPTIONAL_STRING.optional().custom(rejectDotDot),
	content: Joi.string().allow("").optional(),
	files: Joi.array().items(RESOURCE_FILE).optional(),
});
const RESOURCE_SET_CREATE = Joi.object({
	name: STRING.required(),
	tags: TAGS.optional(),
	resources: Joi.array().items(RESOURCE).optional(),
	syncRoleIds: SYNC_ROLE_IDS,
});
const RESOURCE_SET_UPDATE = Joi.object({
	name: STRING.optional(),
	tags: TAGS.optional(),
	resources: Joi.array().items(RESOURCE).optional(),
	syncRoleIds: SYNC_ROLE_IDS,
});
const RESOURCE_SET_IMPORT = Joi.alternatives()
	.try(
		Joi.object({
			kind: Joi.string().valid("target-server.resource-sets").required(),
			resourceSets: Joi.array().items(RESOURCE_SET_CREATE).min(1).required(),
		}),
		RESOURCE_SET_CREATE,
		Joi.array().items(RESOURCE_SET_CREATE).min(1),
	)
	.required();

const PRICE = Joi.number().min(0).max(1_000_000);
const PRICING_RULE = Joi.object({
	agent: Joi.string().trim().min(1).max(100).default("*"),
	model: Joi.string().trim().min(1).max(200).default("*"),
	inputPerMtok: PRICE.required(),
	outputPerMtok: PRICE.required(),
	cacheReadPerMtok: PRICE.allow(null).default(null),
	cacheWritePerMtok: PRICE.allow(null).default(null),
	// '' = always; otherwise the instant the tariff starts applying.
	effectiveFrom: Joi.alternatives().try(Joi.string().valid(""), ISO_TIME).default(""),
});
/**
 * A pricing file. The (agent, model, effectiveFrom) triple is the table's
 * unique key, so a file repeating it is ambiguous and is rejected up front
 * rather than silently letting the last row win.
 */
const PRICING_IMPORT = Joi.object({
	kind: Joi.string().valid("target.pricing").optional(),
	mode: Joi.string().valid("replace", "merge").default("replace"),
	rules: Joi.array()
		.items(PRICING_RULE)
		.max(500)
		.unique((a, b) => a.agent === b.agent && a.model === b.model && a.effectiveFrom === b.effectiveFrom)
		.required(),
});

/**
 * `GET /api/pricing/estimate` query. Needs something to group history by (a
 * template or an agent); `model` only narrows an agent, so it needs one.
 */
const PRICING_ESTIMATE_QUERY = Joi.object({
	templateId: Joi.string().trim().min(1).max(200),
	agent: Joi.string().trim().min(1).max(100),
	model: Joi.string().trim().min(1).max(200),
	steps: Joi.number().integer().min(1).max(10_000),
})
	.or("templateId", "agent")
	.with("model", "agent");

/**
 * `PUT /api/settings/otel`. Every field is optional except that an enabled
 * exporter needs an endpoint; omitted fields keep their stored value. In
 * `headers`, a name with a value sets it, a name with null or "" keeps the
 * stored secret, and names not listed are removed. The SSRF check on the
 * endpoint is async (DNS) and runs in the route, not here.
 */
// Names are checked in `.custom` rather than as a pattern key: `stripUnknown` would silently drop a bad name.
const OTEL_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
const OTEL_SETTINGS = Joi.object({
	enabled: Joi.boolean(),
	endpoint: Joi.when("enabled", {
		is: true,
		then: Joi.string().trim().min(1).max(2048).required(),
		otherwise: Joi.string().trim().max(2048).allow(""),
	}),
	headers: Joi.object()
		.pattern(Joi.string(), Joi.string().max(4096).allow("", null))
		.max(20)
		.custom((headers, helpers) => {
			const bad = Object.keys(headers).find((name) => !OTEL_HEADER_NAME.test(name));
			return bad === undefined ? headers : helpers.message("Header names may only contain letters, digits and !#$%&'*+.^_`|~-");
		}),
	signals: Joi.array().items(Joi.string().valid("traces", "metrics")).min(1).unique(),
	sendContent: Joi.boolean(),
	metricsTemporality: Joi.string().valid("cumulative", "delta"),
	langfuseAttrs: Joi.boolean(),
});

export const BLUEPRINTS = {
	"otel.settings": OTEL_SETTINGS,
	"pricing.estimate_query": PRICING_ESTIMATE_QUERY,
	"pricing.rule": PRICING_RULE,
	"pricing.import": PRICING_IMPORT,
	"user.create": Joi.object({
		email: EMAIL,
		role_id: Joi.string().trim().min(1).required(),
		activation: USER_CREATE_ACTIVATION.optional(),
	}),
	"platform.org.create": Joi.object({
		name: Joi.string().trim().min(1).max(100).required(),
		slug: Joi.string()
			.trim()
			.lowercase()
			.pattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
			.max(64)
			.required(),
		admin_email: EMAIL,
		activation: USER_CREATE_ACTIVATION.optional(),
	}),
	"platform.org.status": Joi.object({
		status: Joi.string().valid("active", "disabled").required(),
	}),
	"platform.org.delete": Joi.object({
		confirm_slug: Joi.string().trim().min(1).max(64).required(),
	}),
	"user.role": Joi.object({
		role_id: Joi.string().trim().min(1).required(),
	}),
	"role.create": Joi.object({
		name: Joi.string().trim().min(1).max(100).required(),
		permissions: Joi.array().items(Joi.string().trim().min(1)).required(),
	}),
	"role.update": Joi.object({
		name: Joi.string().trim().min(1).max(100).required(),
		permissions: Joi.array().items(Joi.string().trim().min(1)).required(),
	}),
	"auth.login": Joi.object({ email: EMAIL, password: Joi.string().required() }).unknown(true),
	"auth.selectOrg": Joi.object({
		org_id: Joi.string().trim().min(1).required(),
		token: Joi.string().trim().min(1).optional(),
	}),
	"auth.forgot": Joi.object({ email: EMAIL }),
	"auth.passwordReset": Joi.object({
		deliver: Joi.string().valid("email", "link").required(),
	}),
	"auth.setup": Joi.object({ token: TOKEN, password: PASSWORD }),
	"auth.reset": Joi.object({ token: TOKEN, password: PASSWORD }),

	"sync.register": Joi.object({
		name: OPTIONAL_STRING.optional(),
		instance_id: OPTIONAL_STRING.optional(),
		display_name: OPTIONAL_STRING.optional(),
		version: OPTIONAL_STRING.optional(),
		capabilities: CAPABILITIES.optional(),
		registration_secret: OPTIONAL_STRING.optional(),
	}),
	"sync.heartbeat": Joi.object({
		status: Joi.string().valid("idle", "busy").required(),
		capabilities: CAPABILITIES.optional(),
		version: OPTIONAL_STRING.optional(),
		hub_version: OPTIONAL_STRING.optional(),
		instance_id: OPTIONAL_STRING.optional(),
		active_remote_ids: Joi.array().items(STRING).optional(),
		sent_at: ISO_TIME.optional(),
	}),
	"sync.command_ack": Joi.object({
		status: Joi.string().valid("applied", "failed").required(),
		local_id: OPTIONAL_STRING.optional(),
		remote_id: OPTIONAL_STRING.optional(),
		result: Joi.object().optional(),
		error: Joi.object().optional(),
	}),
	"sync.events": Joi.object({
		batch_id: OPTIONAL_STRING.optional(),
		events: Joi.array().items(SYNC_EVENT_ITEM).min(1).required(),
	}),
	"sync.remote_workflow.create": Joi.object({
		client_id: STRING.required(),
		name: STRING.required(),
		conversation_context: OPTIONAL_STRING.optional(),
		agent: Joi.string().valid("claude", "free-code", "cursor", "copilot", "codex").optional(),
		template_id: STRING.optional(),
		schedule: REMOTE_SCHEDULE.optional(),
		// Failure recovery: the workflow's recovery model, sent on workflow.create
		// only when given, and steps queued as step.add after it, each with its
		// recover_on_failure / max_recoveries.
		recovery_model: RECOVERY_MODEL.optional(),
		// Failure recovery's effort (the same rule as its model; checked against `agent`).
		recovery_effort: RECOVERY_EFFORT.optional(),
		steps: Joi.array().items(REMOTE_CREATE_STEP).optional(),
	}),
	"sync.remote_workflow.schedule": REMOTE_SCHEDULE,
	"sync.remote_workflow.steps_from_template": Joi.object({
		template_id: STRING.required(),
	}),
	"sync.remote_workflow.enqueue_command": Joi.object({
		type: Joi.string()
			.valid(...COMMAND_TYPES)
			.required(),
		// Allow command-specific keys (e.g. step_keys) — stripUnknown on a bare
		// Joi.object() would drop them before resolveRunCommandPayload runs.
		payload: Joi.object().unknown(true).optional().default({}),
	}),
	"sync.remote_workflow.run_selection": Joi.object({
		step_keys: Joi.array().items(STEP_KEY).min(1).required(),
	}),
	"sync.remote_workflow.set_tcps": Joi.object({
		tcp_selections: Joi.array().items(TCP_SELECTION).required(),
	}),
	"sync.remote_workflow.set_resource_sets": Joi.object({
		resource_selections: Joi.array().items(RESOURCE_SELECTION).required(),
	}),
	"sync.resource.upsert": Joi.object({
		resource: Joi.object({
			id: STRING.required(),
			name: STRING.required(),
			data: Joi.object().unknown(true).default({}),
		}).required(),
	}),
	"sync.resource.import": Joi.object({
		contract_version: Joi.string().valid("sync/v2").optional(),
		domain: Joi.string().valid("templates", "tcp_tools", "resource_sets").optional(),
		resources: Joi.array()
			.items(
				Joi.object({
					id: STRING.required(),
					name: STRING.required(),
					data: Joi.object().unknown(true).default({}),
				}),
			)
			.min(1)
			.required(),
	}),
	"device_link.create": Joi.object({
		contract_version: Joi.string().valid("device-link/v1").required(),
		device_name: Joi.string().trim().min(1).max(200).required(),
		hub_version: OPTIONAL_STRING.optional(),
		public_key: DEVICE_PUBLIC_KEY.required(),
		requested_scopes: Joi.array().items(Joi.string().valid("ingest:write", "sync:write")).min(1).unique().required(),
	}),
	"device_link.rotate": Joi.object({
		public_key: DEVICE_PUBLIC_KEY.required(),
	}),

	"catalog.template.create": TEMPLATE_CREATE,
	"catalog.template.update": TEMPLATE_UPDATE,
	"catalog.templates.import": TEMPLATE_IMPORT,
	"catalog.tcp.create": TCP_CREATE,
	"catalog.tcp.update": TCP_UPDATE,
	"catalog.tcps.import": TCP_IMPORT,
	"catalog.pipeline.create": PIPELINE_CREATE,
	"catalog.pipeline.update": PIPELINE_UPDATE,
	"catalog.pipelines.import": PIPELINE_IMPORT,
	"catalog.resource_set.create": RESOURCE_SET_CREATE,
	"catalog.resource_set.update": RESOURCE_SET_UPDATE,
	"catalog.resource_sets.import": RESOURCE_SET_IMPORT,

	...COMMAND_PAYLOADS,
	...EVENT_PAYLOADS,
};

const OPTS = { abortEarly: false, stripUnknown: true, convert: true };

const MESSAGES = {
	"string.email": "Enter a valid email address",
	"string.min": "Must be at least {#limit} characters",
	"string.max": "Must be at most {#limit} characters",
	"string.hex": "Invalid token",
	"string.length": "Invalid token",
	"any.required": "Required",
	"any.only": "Invalid value",
};

function toFieldError(d) {
	return {
		field: d.path.join(".") || "_",
		code: d.type,
		message: d.message.replace(/^"[^"]+"\s/, ""),
	};
}

/** → { ok: true, value } | { ok: false, errors: [{ field, code, message }] } */
export function validate(name, input) {
	const schema = BLUEPRINTS[name];
	if (!schema) throw new Error(`unknown blueprint: ${name}`);
	const { value, error } = schema.validate(input ?? {}, { ...OPTS, messages: MESSAGES });
	if (!error) return { ok: true, value };
	return { ok: false, errors: error.details.map(toFieldError) };
}

/** Validate a server→client command payload by command type string. */
export function validateCommand(type, payload) {
	if (typeof type !== "string" || !type) {
		return {
			ok: false,
			errors: [{ field: "type", code: "any.required", message: "Required" }],
		};
	}
	const key = `command.${type}`;
	if (!BLUEPRINTS[key]) {
		return {
			ok: false,
			errors: [{ field: "type", code: "unknown_command_type", message: `Unknown command type: ${type}` }],
		};
	}
	return validate(key, payload);
}

/** Validate a client→server sync event payload by event type string. */
export function validateEvent(type, payload) {
	if (typeof type !== "string" || !type) {
		return {
			ok: false,
			errors: [{ field: "type", code: "any.required", message: "Required" }],
		};
	}
	const key = `event.${type}`;
	if (!BLUEPRINTS[key]) {
		return {
			ok: false,
			errors: [{ field: "type", code: "unknown_event_type", message: `Unknown event type: ${type}` }],
		};
	}
	return validate(key, payload ?? {});
}

/** Validate sync event batch envelope and each event payload. */
export function validateSyncEventBatch(body) {
	const batch = validate("sync.events", body);
	if (!batch.ok) return batch;
	const errors = [];
	for (let i = 0; i < batch.value.events.length; i++) {
		const event = batch.value.events[i];
		const pv = validateEvent(event.type, event.payload);
		if (!pv.ok) {
			for (const e of pv.errors) {
				const prefix = e.field === "type" ? `events.${i}.type` : `events.${i}.payload.${e.field}`;
				errors.push({ ...e, field: prefix });
			}
		}
	}
	if (errors.length) return { ok: false, errors };
	return batch;
}
