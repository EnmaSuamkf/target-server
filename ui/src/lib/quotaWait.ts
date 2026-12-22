/**
 * A workflow held for quota, as the dashboard shows it (contract row S7): the panel's
 * fields, the words of each blocking window, the local times and the live relative times,
 * the words of a run the client holds for quota, and the rule for a Target's milestone that
 * waits for quota. Pure, so node:test can load it without a DOM. The clock is always a
 * parameter (`nowMs`), never read here.
 */
import type { QuotaWait } from "../api/types.ts";
import { formatCountdown } from "./retryCountdown.ts";

type BlockingWindow = QuotaWait["blockingWindows"][number];

/** Shown where a value is not known. */
const UNKNOWN = "—";

/** The harnesses a wait can come from (contract row K3), in the words the panel shows. */
const QUOTA_HARNESS_LABELS = new Map<string, string>([
	["claude", "Claude"],
	["codex", "Codex"],
	["copilot", "GitHub Copilot"],
]);

/**
 * Shown in place of a value an older hub does not send (the harness, the effective threshold): the
 * panel says so, and never shows a guessed value in its place.
 */
export const QUOTA_NOT_REPORTED = "Not reported by this hub";

/** The harness in words, or null when the hub did not send one. It is never read from the runner. */
export function quotaHarnessLabel(harness: string | null | undefined): string | null {
	return harness ? (QUOTA_HARNESS_LABELS.get(harness) ?? null) : null;
}

/**
 * The hub's window kind in words; a kind it does not name is shown as sent. The GitHub Copilot kinds
 * (`premium_requests`, the monthly premium-request allowance, and `ai_credits`) read as their own words,
 * never as a five-hour or a weekly window.
 */
export function quotaWindowKindLabel(kind: string | null): string {
	if (kind === "five_hour") return "5-hour";
	if (kind === "weekly") return "Weekly";
	if (kind === "premium_requests") return "Premium requests";
	if (kind === "ai_credits") return "AI credits";
	return kind || "window";
}

/**
 * A date and time in the browser's time zone, as the browser writes it ("20 Dec 2026, 18:00").
 * Null when the value is missing or cannot be read.
 */
export function formatLocalTime(iso: string | null | undefined): string | null {
	if (!iso) return null;
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return null;
	return at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * `iso` as a time relative to `nowMs`: `in 2m 05s` before it, `2m 05s ago` after it, and `now`
 * within a second. The countdown format of the retry waits. Null when the value is missing or
 * cannot be read.
 */
export function relativeToNow(iso: string | null | undefined, nowMs: number): string | null {
	if (!iso) return null;
	const at = Date.parse(iso);
	if (Number.isNaN(at)) return null;
	const diffMs = at - nowMs;
	if (Math.abs(diffMs) < 1000) return "now";
	return diffMs > 0 ? `in ${formatCountdown(Math.ceil(diffMs / 1000))}` : `${formatCountdown(Math.floor(-diffMs / 1000))} ago`;
}

export interface QuotaWindowView {
	/** `5-hour` or `Weekly`, or the kind as sent. */
	kind: string;
	/** The scope the hub names; null when it names none. */
	scope: string | null;
	/** `95% used`, or `usage unknown`. */
	used: string;
	/** `resets 20 Dec 2026, 18:00` in local time, or `reset time unknown`. */
	resets: string;
}

/**
 * A usage percentage without its sign: whole when it is whole, one decimal otherwise, rounded DOWN, so a
 * value under the threshold never reads as crossed (89.96 reads 89.9, not 90). The epsilon keeps a
 * binary-float product such as 94.6 * 10 from landing just under 946.
 */
export function percentValue(value: number): string {
	return String(Math.floor(value * 10 + 1e-9) / 10);
}

function windowView(w: BlockingWindow): QuotaWindowView {
	const resetsLocal = formatLocalTime(w.resetsAt);
	return {
		kind: quotaWindowKindLabel(w.kind),
		scope: w.scope || null,
		used: w.usedPercent == null ? "usage unknown" : `${percentValue(w.usedPercent)}% used`,
		resets: resetsLocal ? `resets ${resetsLocal}` : "reset time unknown",
	};
}

export interface QuotaWaitView {
	runner: string;
	/** The harness in words (`Claude`, `Codex`, `GitHub Copilot`), or `QUOTA_NOT_REPORTED`. */
	harness: string;
	model: string;
	reason: string;
	windows: QuotaWindowView[];
	/** The threshold the hub sent (`threshold_percent`), as before, or a dash. */
	threshold: string;
	/** The effective threshold of the wait (`effectiveThreshold`), or `QUOTA_NOT_REPORTED` for an older hub. */
	effectiveThreshold: string;
	since: string;
	lastCheck: string;
	/** The next check: its local time, and how far it is from `nowMs`. Null when the hub has not set one. */
	nextCheck: { absolute: string; relative: string } | null;
	checks: string;
	pausedByOperator: boolean;
}

/** The panel's fields for `wait`, measured at `nowMs`. */
export function quotaWaitView(wait: QuotaWait, nowMs: number): QuotaWaitView {
	const nextAbsolute = formatLocalTime(wait.nextCheckAt);
	return {
		runner: wait.runner || UNKNOWN,
		harness: quotaHarnessLabel(wait.harness) ?? QUOTA_NOT_REPORTED,
		model: wait.model || UNKNOWN,
		reason: wait.reason || UNKNOWN,
		windows: wait.blockingWindows.map(windowView),
		threshold: wait.thresholdPercent == null ? UNKNOWN : `${wait.thresholdPercent}%`,
		effectiveThreshold: wait.effectiveThreshold == null ? QUOTA_NOT_REPORTED : `${wait.effectiveThreshold}%`,
		since: formatLocalTime(wait.since) ?? UNKNOWN,
		lastCheck: formatLocalTime(wait.lastCheckAt) ?? UNKNOWN,
		nextCheck: nextAbsolute ? { absolute: nextAbsolute, relative: relativeToNow(wait.nextCheckAt, nowMs) ?? UNKNOWN } : null,
		checks: String(wait.checks),
		pausedByOperator: wait.pausedByOperator,
	};
}

/** The panel shows while the workflow has a quota wait, and goes when the next refresh says null. */
export function quotaWaitPanelVisible(wait: QuotaWait | null | undefined): wait is QuotaWait {
	return wait != null;
}

/** The command that rechecks a quota wait now (contract row S8). */
export const QUOTA_RECHECK_COMMAND = "workflow.quota_recheck";

/** Whether the operator can send a recheck: the hub advertises the command and the user may execute the workflow. */
export function quotaRecheckAvailable(commands: readonly string[] | null | undefined, canExecute: boolean): boolean {
	return canExecute && Array.isArray(commands) && commands.includes(QUOTA_RECHECK_COMMAND);
}

/**
 * A recheck is in flight: one being sent, or one queued that the hub has not answered. While it is,
 * no second recheck is sent for the workflow.
 */
export function quotaRecheckInFlight(pendingCommands: readonly { type: string }[], sending: boolean): boolean {
	return sending || pendingCommands.some((c) => c.type === QUOTA_RECHECK_COMMAND);
}

export interface QuotaRecheckOutcome {
	/** `pending` while the recheck is queued or being sent; the rest are the hub's answer. */
	kind: "pending" | "resumed" | "still_waiting" | "no_quota_wait" | "failed" | "applied";
	text: string;
}

/**
 * The text of a recheck's outcome, measured at `nowMs`. `command` is the recheck once it is known, or
 * null: `sent` says one was sent and is not in the lists yet (still pending). Null when there is nothing.
 */
export function quotaRecheckOutcome(
	command: { status: string; result?: Record<string, unknown> | null; error?: { code?: string; message?: string } | null } | null | undefined,
	nowMs: number,
	sent = false,
): QuotaRecheckOutcome | null {
	if (!command) return sent ? { kind: "pending", text: "Recheck sent — waiting for the client…" } : null;
	const error = command.error;
	if (error?.code === "no_quota_wait") return { kind: "no_quota_wait", text: "No quota wait to recheck — it has already cleared." };
	if (error) return { kind: "failed", text: error.message ? `Recheck failed: ${error.message}` : "Recheck failed." };
	// A failed ack may carry no error object: it is still a failure, not an applied recheck.
	if (command.status === "failed") return { kind: "failed", text: "Recheck failed." };
	const result = command.result;
	if (result && typeof result === "object") {
		if (result.resumed === true) return { kind: "resumed", text: "Resumed" };
		const wait = result.quota_wait;
		const nextIso = wait && typeof wait === "object" ? (wait as { next_check_at?: unknown }).next_check_at : undefined;
		const next = typeof nextIso === "string" ? relativeToNow(nextIso, nowMs) : null;
		return { kind: "still_waiting", text: next ? `Still waiting · next check ${next}` : "Still waiting" };
	}
	if (command.status === "pending" || command.status === "delivered") return { kind: "pending", text: "Recheck sent — waiting for the client…" };
	return { kind: "applied", text: "Recheck applied on the client." };
}

/** The label of a run the client is still on: a run held for quota is waiting, not running. */
export function runInFlightLabel(status: string | null | undefined): string {
	return status === "quota_wait" ? "Waiting for quota…" : "Running…";
}
