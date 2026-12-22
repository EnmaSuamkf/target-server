/**
 * The dashboard's rules for the harness and the effective threshold of a quota wait (milestone 6, contract
 * row K3), without a browser: each wait's panel shows its harness (Claude, Codex or GitHub Copilot) and its
 * effective threshold, with the Claude override (85) and an inheriting Codex wait (90) told apart; an older
 * hub's wait says "Not reported by this hub" for both, with no guessed value, and keeps the runner and the
 * threshold the hub sent; the rows sit in the panel's existing grid, so they keep the 390 px and 1440 px
 * layouts; and no settings panel or settings control is in the dashboard. Pure helpers from ui/src/lib, and
 * source checks of the components, in the style of quota-wait-copilot-ui.test.mjs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { QUOTA_NOT_REPORTED, quotaHarnessLabel, quotaWaitView } from "../ui/src/lib/quotaWait.ts";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
/** The ISO time `seconds` after NOW (negative = before it). */
const at = (seconds) => new Date(NOW + seconds * 1000).toISOString();
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const SRC = new URL("../ui/src/", import.meta.url);
const SRC_DIR = fileURLToPath(SRC);

/** A QuotaWait (camelCase, the dashboard's type) of `harness`, with the K3 fields as the hub sent them. */
const wait = (harness, over = {}) => ({
	runner: harness,
	harness,
	model: `${harness}-fixture-model`,
	stepId: "step-1",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "premium_requests 96% used",
	thresholdPercent: 90,
	effectiveThreshold: 90,
	blockingWindows: [{ kind: "premium_requests", scope: "account", usedPercent: 96, resetsAt: "2027-01-01T00:00:00.000Z" }],
	since: at(-60),
	nextCheckAt: at(600),
	lastCheckAt: at(-60),
	checks: 1,
	pausedByOperator: false,
	...over,
});

/** A wait from an older hub: no harness and no effective threshold, the runner and threshold it always sent. */
const olderHubWait = (over = {}) => wait("copilot", { harness: null, effectiveThreshold: null, ...over });

test("the harness reads in words: Claude, Codex and GitHub Copilot; nothing else is a harness", () => {
	assert.equal(quotaHarnessLabel("claude"), "Claude");
	assert.equal(quotaHarnessLabel("codex"), "Codex");
	assert.equal(quotaHarnessLabel("copilot"), "GitHub Copilot");
	for (const unknown of [null, undefined, "", "cursor", "Claude", "constructor", "toString"]) {
		assert.equal(quotaHarnessLabel(unknown), null, `${JSON.stringify(unknown)} is not a known harness`);
	}
});

test("each wait's panel shows its own harness and its effective threshold, at the default 90", () => {
	for (const [harness, label] of [
		["claude", "Claude"],
		["codex", "Codex"],
		["copilot", "GitHub Copilot"],
	]) {
		const view = quotaWaitView(wait(harness), NOW);
		assert.equal(view.harness, label, harness);
		assert.equal(view.effectiveThreshold, "90%", `${harness} at the default`);
		assert.equal(view.threshold, "90%", "the threshold the hub sent still shows");
		assert.equal(view.runner, harness, "the runner still shows as the hub sent it");
	}
});

test("a Claude override and an inheriting Codex wait show their own effective thresholds: 85 and 90", () => {
	// The Claude wait overrides the threshold to 85 and is at 86%; the Codex wait inherits the default 90 at 91%.
	const claude = quotaWaitView(wait("claude", { thresholdPercent: 85, effectiveThreshold: 85 }), NOW);
	assert.equal(claude.harness, "Claude");
	assert.equal(claude.effectiveThreshold, "85%");
	const codex = quotaWaitView(wait("codex", { thresholdPercent: 90, effectiveThreshold: 90 }), NOW);
	assert.equal(codex.harness, "Codex");
	assert.equal(codex.effectiveThreshold, "90%");
});

test("an older hub's wait shows both new values as not reported, with no guessed value, and keeps the runner and threshold", () => {
	const view = quotaWaitView(olderHubWait(), NOW);
	assert.equal(view.harness, QUOTA_NOT_REPORTED);
	assert.equal(view.effectiveThreshold, QUOTA_NOT_REPORTED);
	assert.equal(view.runner, "copilot", "the runner the hub sent still shows");
	assert.equal(view.threshold, "90%", "the threshold the hub sent still shows, as before");
	// No value is guessed: the unknown harness is not the runner's label, and the unknown threshold has no number.
	assert.notEqual(view.harness, "GitHub Copilot", "the harness is not read from the runner");
	assert.equal(/\d/.test(view.effectiveThreshold), false, "the effective threshold shows no number");
	assert.equal(/\d/.test(view.harness), false);
});

test("a wait with a known harness but no effective threshold reads the harness and marks the threshold unknown", () => {
	const view = quotaWaitView(wait("codex", { effectiveThreshold: null }), NOW);
	assert.equal(view.harness, "Codex");
	assert.equal(view.effectiveThreshold, QUOTA_NOT_REPORTED, "not guessed from the threshold 90");
	assert.equal(view.threshold, "90%");
});

test("a wait with an effective threshold but no harness reads the threshold and marks the harness unknown", () => {
	const view = quotaWaitView(wait("claude", { harness: null, effectiveThreshold: 85 }), NOW);
	assert.equal(view.harness, QUOTA_NOT_REPORTED, "not guessed from the runner");
	assert.equal(view.effectiveThreshold, "85%");
});

test("the panel's rows: the harness after the runner, the effective threshold after the threshold, the unknown muted", () => {
	const panel = read("../ui/src/components/QuotaWaitPanel.tsx");
	assert.match(panel, /import \{ QUOTA_NOT_REPORTED, quotaWaitPanelVisible, quotaWaitView \} from "\.\.\/lib\/quotaWait\.ts";/);
	const at_ = (needle) => {
		const i = panel.indexOf(needle);
		assert.ok(i >= 0, `${needle} is in the panel`);
		return i;
	};
	assert.ok(at_("<dt>Runner</dt>") < at_("<dt>Harness</dt>"), "the harness follows the runner");
	assert.ok(at_("<dt>Harness</dt>") < at_("<dt>Model</dt>"), "and comes before the model");
	assert.ok(at_("<dt>Threshold</dt>") < at_("<dt>Effective threshold</dt>"), "the effective threshold follows the threshold");
	assert.ok(at_("<dt>Effective threshold</dt>") < at_("<dt>Since</dt>"), "and comes before the times");
	assert.match(panel, /<dd className=\{view\.harness === QUOTA_NOT_REPORTED \? "hint" : undefined\} data-harness>\s*\{view\.harness\}\s*<\/dd>/);
	assert.match(panel, /<dd className=\{view\.effectiveThreshold === QUOTA_NOT_REPORTED \? "hint" : undefined\} data-effective-threshold>\s*\{view\.effectiveThreshold\}\s*<\/dd>/);
	// The existing rows are untouched.
	assert.match(panel, /<dt>Runner<\/dt>\s*<dd>\{view\.runner\}<\/dd>/);
	assert.match(panel, /<dt>Threshold<\/dt>\s*<dd>\{view\.threshold\}<\/dd>/);
});

test("layouts at 390 px and 1440 px: the new rows sit in the panel's own grid, which stacks at 640 px", () => {
	const panel = read("../ui/src/components/QuotaWaitPanel.tsx");
	const gridOpen = panel.indexOf('<dl className="quota-wait__grid">');
	const gridClose = panel.indexOf("</dl>", gridOpen);
	assert.ok(gridOpen > 0 && gridClose > gridOpen, "the rows are inside the grid");
	for (const needle of ["<dt>Harness</dt>", "<dt>Effective threshold</dt>"]) {
		const i = panel.indexOf(needle);
		assert.ok(i > gridOpen && i < gridClose, `${needle} is inside the grid`);
	}
	const css = read("../ui/src/styles/global.css");
	// 1440 px: two columns, label and value; 390 px (at or below 640 px): one column, a label above its value.
	assert.match(css, /\.quota-wait__grid \{ display: grid; grid-template-columns: max-content minmax\(0, 1fr\);/);
	const phoneBlock = css.slice(css.indexOf("@media (max-width: 640px) {\n\t.quota-wait__grid"));
	assert.match(phoneBlock, /\.quota-wait__grid \{ grid-template-columns: minmax\(0, 1fr\); gap: 0; \}/);
	assert.match(css, /\.quota-wait__grid dd \{ margin: 0; min-width: 0; overflow-wrap: anywhere; \}/, "a long value wraps in both layouts");
	assert.match(css, /^\.hint \{/m, "the unknown text uses the muted hint style");
});

test("the type of a wait declares the harness and the effective threshold the hub sends (K3)", () => {
	const types = read("../ui/src/api/types.ts");
	assert.match(types, /harness: "claude" \| "codex" \| "copilot" \| null;/);
	assert.match(types, /effectiveThreshold: number \| null;/);
});

test("no settings panel and no settings control in the dashboard: no quota settings route, no quota settings component, no form control in the panel", () => {
	const files = fs.readdirSync(SRC, { recursive: true }).filter((f) => /\.(tsx?|css)$/.test(f));
	assert.ok(files.length > 20, "the walk reaches the dashboard sources");
	for (const f of files) {
		const text = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
		assert.doesNotMatch(text, /settings\/quota/, `${f} does not call the hub's quota settings route`);
		assert.doesNotMatch(text, /QuotaSettings|quotaSettings|HarnessSettings/, `${f} has no quota settings component`);
	}
	const panel = read("../ui/src/components/QuotaWaitPanel.tsx");
	assert.doesNotMatch(panel, /<(input|select|textarea|form)\b/, "the wait panel has no form control");
	assert.doesNotMatch(panel, /<button\b/, "the wait panel has no button of its own; a caller's control goes in its children");
});
