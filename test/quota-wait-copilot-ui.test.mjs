/**
 * The dashboard's rules for a GitHub Copilot quota wait (milestone 5, contract rows S1, S2, S7), without a
 * browser: the panel's fields for a copilot wait (runner, model, reason, the premium-requests or AI-credits
 * window with its reset, threshold, next check with its countdown, checks, Paused by operator), the words
 * of the Copilot window kinds, the panel clearing when the wait is gone, the Targets hint "waiting for
 * quota" with the milestone shown active, and the layout rules at 390 px and 1440 px (global.css).
 * Pure helpers from ui/src/lib, and source checks of the components, in the style of quota-wait-ui.test.mjs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { workflowStatusLabel } from "../ui/src/lib/workflowStatus.ts";
import { quotaWaitPanelVisible, quotaWaitView, quotaWindowKindLabel } from "../ui/src/lib/quotaWait.ts";
import { milestoneLook, milestoneWaitsForQuota } from "../ui/src/lib/targets.ts";
import { BREAKPOINTS } from "../ui/src/lib/breakpoints.ts";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
/** The ISO time `seconds` after NOW (negative = before it). */
const at = (seconds) => new Date(NOW + seconds * 1000).toISOString();
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const local = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const RESET = "2027-01-01T00:00:00.000Z";
/** A copilot QuotaWait (S6, camelCase) as a workflow object carries it: a monthly premium-requests window. */
const copilot = (over = {}) => ({
	runner: "copilot",
	model: "copilot-fixture-model",
	stepId: "step-copilot",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "premium_requests 96% used",
	thresholdPercent: 90,
	blockingWindows: [{ kind: "premium_requests", scope: "account", usedPercent: 96, resetsAt: RESET }],
	since: at(-60),
	nextCheckAt: at(600),
	lastCheckAt: at(-60),
	checks: 3,
	pausedByOperator: false,
	...over,
});

test("the Copilot window kinds read in their own words, never as a five-hour or a weekly window", () => {
	assert.equal(quotaWindowKindLabel("premium_requests"), "Premium requests");
	assert.equal(quotaWindowKindLabel("ai_credits"), "AI credits");
	assert.notEqual(quotaWindowKindLabel("premium_requests"), "5-hour");
	assert.notEqual(quotaWindowKindLabel("ai_credits"), "Weekly");
	// The existing words stay, and a kind the hub does not name is still shown as sent.
	assert.equal(quotaWindowKindLabel("five_hour"), "5-hour");
	assert.equal(quotaWindowKindLabel("weekly"), "Weekly");
	assert.equal(quotaWindowKindLabel("monthly"), "monthly");
});

test("a copilot wait's panel shows its runner, model, reason, premium-requests window with its reset, threshold and checks", () => {
	const view = quotaWaitView(copilot(), NOW);
	assert.equal(view.runner, "copilot");
	assert.equal(view.model, "copilot-fixture-model");
	assert.equal(view.reason, "premium_requests 96% used");
	assert.equal(view.threshold, "90%");
	assert.equal(view.checks, "3");
	assert.equal(view.pausedByOperator, false);
	assert.equal(view.since, local(at(-60)));
	assert.equal(view.lastCheck, local(at(-60)));
	assert.deepEqual(view.windows, [{ kind: "Premium requests", scope: "account", used: "96% used", resets: `resets ${local(RESET)}` }]);
});

test("a copilot wait's next check reads as its local time and a live countdown", () => {
	const view = quotaWaitView(copilot(), NOW);
	assert.deepEqual(view.nextCheck, { absolute: local(at(600)), relative: "in 10m 00s" });
	const due = quotaWaitView(copilot({ nextCheckAt: at(-30) }), NOW);
	assert.equal(due.nextCheck.relative, "30s ago", "a check that is past reads as ago, never as a negative countdown");
});

test("an invalid_reset copilot wait: its AI-credits window has no reset time, and the next check still counts down", () => {
	const view = quotaWaitView(
		copilot({
			reason: "invalid_reset",
			blockingWindows: [{ kind: "ai_credits", scope: null, usedPercent: 100, resetsAt: null }],
		}),
		NOW,
	);
	assert.equal(view.reason, "invalid_reset", "the reason is shown as the hub sent it");
	assert.deepEqual(view.windows, [{ kind: "AI credits", scope: null, used: "100% used", resets: "reset time unknown" }]);
	assert.equal(view.nextCheck.relative, "in 10m 00s");
	assert.ok(view.windows.every((w) => w.kind !== "5-hour" && w.kind !== "Weekly"));
});

test("a paused copilot wait is flagged as paused by the operator; the checks count comes through", () => {
	const view = quotaWaitView(copilot({ pausedByOperator: true, checks: 12 }), NOW);
	assert.equal(view.pausedByOperator, true);
	assert.equal(view.checks, "12");
	assert.equal(quotaWaitView(copilot(), NOW).pausedByOperator, false);
});

test("the panel clears when the copilot wait is gone: no panel without a wait, and the status reads as it is again", () => {
	assert.equal(quotaWaitPanelVisible(copilot()), true, "the panel shows while the copilot wait is set");
	assert.equal(quotaWaitPanelVisible(null), false, "a refresh that says no wait removes the panel");
	assert.equal(quotaWaitPanelVisible(undefined), false);
	// After the resume the workflow reads running, so its badge no longer says Quota wait.
	assert.equal(workflowStatusLabel("quota_wait"), "Quota wait");
	assert.equal(workflowStatusLabel("running"), "running");
});

test("the Targets hint: a milestone with a copilot workflow held for quota shows the hint and reads active, never failed", () => {
	// A copilot workflow on the Target row carries only its status: held for quota is `quota_wait`.
	const held = [{ status: "quota_wait" }, { status: "completed" }];
	assert.equal(milestoneWaitsForQuota(held), true, "the hint shows");
	assert.equal(milestoneLook("failed", held), "running", "a failed milestone with a copilot wait reads active");
	assert.equal(milestoneLook("running", held), "running");
	assert.equal(milestoneLook("done", held), "done", "a finished milestone stays done");
});

test("the Targets hint is off when no workflow waits, and a real failure stays a failure", () => {
	assert.equal(milestoneWaitsForQuota([{ status: "completed" }]), false);
	assert.equal(milestoneWaitsForQuota([{ status: "failed" }, { status: "draft" }]), false);
	assert.equal(milestoneWaitsForQuota([]), false);
	assert.equal(milestoneLook("failed", [{ status: "failed" }]), "failed", "no wait, so the failure stands");
	assert.equal(milestoneLook("failed", []), "failed");
});

test("the Targets hint reads 'waiting for quota' and sits in the milestone's header, next to its status", () => {
	const detail = read("../ui/src/components/TargetDetail.tsx");
	assert.match(detail, /\{milestoneWaitsForQuota\(m\.workflows\) \? <span className="target-quota-hint" data-quota-hint>waiting for quota<\/span> : null\}/);
	const header = detail.indexOf('<div className="target-milestone__head">');
	const hint = detail.indexOf("data-quota-hint");
	const badge = detail.indexOf("<StatusBadge status={look} />");
	assert.ok(header > 0 && badge > header && hint > badge, "the hint follows the milestone's status badge in its header");
});

test("the Quota wait badge and the panel stay on the Copilot wait's workflow view", () => {
	const badges = read("../ui/src/components/Badges.tsx");
	assert.match(badges, /quota_wait: "badge badge--attention"/);
	const view = read("../ui/src/components/WorkflowDetail.tsx");
	assert.match(view, /<QuotaWaitPanel wait=\{w\.quotaWait\} \/>/, "the panel reads the workflow's quotaWait, whatever its runner");
	const panel = read("../ui/src/components/QuotaWaitPanel.tsx");
	assert.match(panel, /<dt>Runner<\/dt>\s*<dd>\{view\.runner\}<\/dd>/);
	assert.match(panel, /<span className="badge badge--neutral">\{w\.kind\}<\/span>/, "each window shows its kind's words");
});

test("layouts at 390 px and 1440 px: the panel stacks at or below 640 px and keeps two columns above it", () => {
	const css = read("../ui/src/styles/global.css");
	assert.ok(BREAKPOINTS.phone >= 390, "390 px is within the phone layout");
	assert.ok(BREAKPOINTS.phone < 1440, "1440 px is above the phone layout");
	const phoneBlock = css.slice(css.indexOf("@media (max-width: 640px) {\n\t.quota-wait__grid"));
	assert.match(phoneBlock, /\.quota-wait__grid \{ grid-template-columns: minmax\(0, 1fr\); gap: 0; \}/, "one column at 390 px");
	// The default (1440 px) is two columns: label and value, with the value free to wrap.
	assert.match(css, /\.quota-wait__grid \{ display: grid; grid-template-columns: max-content minmax\(0, 1fr\);/);
	assert.match(css, /\.quota-wait__window \{ display: flex; flex-wrap: wrap;/, "a window's kind, usage and reset wrap on a narrow screen");
	assert.match(css, /\.target-milestone__head \{ display: flex; flex-wrap: wrap;/, "the milestone header, with the hint, wraps at 390 px");
	assert.match(css, /\.target-quota-hint \{ color: var\(--attention-700\); font-size: var\(--text-xs\); font-weight: 500; overflow-wrap: anywhere; \}/);
});
