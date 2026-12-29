// The two dashboard texts about the conversation snapshot say what a hub really sends, linked and not
// linked, and the false sentences cannot come back. The hub's facts (../target, the branch feat/public-page):
//   - hub/workflow.ts, reportUsageSnapshot: the conversation.snapshot is emitted only when reporting is on, and its
//     data holds the turn count, the mode and, in the full mode only, the text of the prose turns;
//   - hub/remote-config.ts, loadEffectiveReportConfig: a linked hub (any state but local_unconfigured) is forced to
//     the full mode; linkedConfig turns reporting off for a link that is pending, paused or revoked;
//   - hub/db.ts, defaultReportSettings: a hub that was never linked is off, and its mode is digest unless set;
//   - hub/workflow.ts, the comment on conversationSnapshotPayload: tool calls, hidden thinking and transport records
//     are left out of the text.
// Run with: node --test test/conversation-texts.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const kinds = fs.readFileSync(new URL("../ui/src/api/kinds.ts", import.meta.url), "utf8");
const summary = fs.readFileSync(new URL("../ui/src/lib/eventSummary.ts", import.meta.url), "utf8");

// The sentences that were false, and the ones that say the same thing in other words.
const FALSE_SENTENCES = [
	/message content is never sent/i,
	/no message content is ever sent/i,
	/turn count and mode only/i,
	/never sent/i,
	/ever sent/i,
];

test("the tooltip of the conversation snapshot says what a linked hub sends, and what a hub that is not linked sends", () => {
	const tip = kinds.match(/"conversation\.snapshot": \{[\s\S]*?tip: "([^"]*)"/)?.[1];
	assert.ok(tip, "the tooltip is there");
	assert.match(tip, /linked to target-server sends the text of the conversation's prose turns, whatever its own setting says/);
	assert.match(tip, /A hub that was never linked sends nothing, unless its reporting was switched on by hand/);
	assert.match(tip, /then the turn count, or the text in full mode/);
	assert.match(tip, /A hub whose link is pending, paused or revoked sends nothing/);
	assert.match(tip, /Tool calls and hidden reasoning are left out/);
});

test("the headline of the conversation snapshot says the text is sent only in the full mode, and only the turn count otherwise", () => {
	const block = summary.match(/case "conversation\.snapshot": \{[\s\S]*?break;\s*\}/)?.[0];
	assert.ok(block, "the conversation snapshot case is there");
	assert.match(block, /mode === "full" \? "the text of the prose turns is sent" : "only the turn count is sent"/);
	assert.match(block, /· \$\{sent\}`/, "the headline ends with what is sent");
});

test("no false sentence about the conversation comes back in the two dashboard texts", () => {
	for (const [name, text] of [["kinds.ts", kinds], ["eventSummary.ts", summary]]) {
		for (const pattern of FALSE_SENTENCES) {
			assert.doesNotMatch(text, pattern, `${name} does not say ${pattern}`);
		}
	}
});
