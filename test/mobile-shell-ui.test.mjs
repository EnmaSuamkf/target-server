/**
 * Source-reading checks for the mobile dashboard shell: one breakpoint set,
 * the compact top-bar account menu at ≤ 640px (desktop bar unchanged), tabs
 * that stay within the viewport and access screens without fixed widths.
 * Style of pricing-ui.test.mjs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const css = read("../ui/src/styles/global.css");
const app = read("../ui/src/App.tsx");
const topbar = read("../ui/src/components/Topbar.tsx");
const breakpoints = read("../ui/src/lib/breakpoints.ts");

const BREAKPOINT_SET = new Set(["420px", "640px", "900px"]);

test("global.css documents one breakpoint set and every width query uses it", () => {
	const head = css.slice(0, css.indexOf(":root"));
	assert.match(head, /Breakpoints — the ONE set/);
	for (const [name, px] of [["compact", "420px"], ["phone", "640px"], ["tablet", "900px"]]) {
		assert.match(head, new RegExp(`--bp-${name}\\s+${px}`));
		assert.match(css, new RegExp(`--bp-${name}: ${px};`));
	}
	const widths = [...css.matchAll(/@media \((?:max|min)-width: ([^)]+)\)/g)].map((m) => m[1]);
	assert.ok(widths.length > 0);
	for (const w of widths) assert.ok(BREAKPOINT_SET.has(w), `@media width ${w} is not in the breakpoint set`);
	// The TypeScript mirror matches the stylesheet.
	assert.match(breakpoints, /compact: 420/);
	assert.match(breakpoints, /phone: 640/);
	assert.match(breakpoints, /tablet: 900/);
	assert.match(breakpoints, /PHONE_QUERY = `\(max-width: \$\{BREAKPOINTS\.phone\}px\)`/);
});

test("App renders the shared Topbar for both shells", () => {
	assert.match(app, /import \{ ChangePasswordButton, Topbar \} from "\.\/components\/Topbar\.tsx"/);
	assert.equal((app.match(/<Topbar\b/g) ?? []).length, 2);
	assert.doesNotMatch(app, /<header className="topbar">/);
});

test("top bar: desktop markup kept, compact account menu at the phone breakpoint", () => {
	assert.match(topbar, /const phone = useMediaQuery\(PHONE_QUERY\)/);
	assert.match(topbar, /phone \? <MobileTopbar \{\.\.\.props\} \/> : <DesktopTopbar \{\.\.\.props\} \/>/);
	// Desktop: the long-standing one-row bar.
	const desktop = topbar.slice(topbar.indexOf("function DesktopTopbar"), topbar.indexOf("function MenuIcon"));
	for (const cls of ["live", "topbar-org", "topbar-org-name", "topbar-signout"]) assert.match(desktop, new RegExp(`className="[^"]*\\b${cls}\\b`));
	assert.match(desktop, /<ChangePasswordButton \/>/);
	// Mobile: brand plus one menu button holding identity, org, live status, Change password and Sign out.
	const mobile = topbar.slice(topbar.indexOf("function MobileTopbar"));
	assert.match(mobile, /<Brand subtitle=\{subtitle\} \/>/);
	assert.match(mobile, /aria-label="Account menu"/);
	assert.match(mobile, /aria-expanded=\{open\}/);
	assert.match(mobile, /aria-controls=\{panelId\}/);
	assert.match(mobile, /\{user\.email\}/);
	assert.match(mobile, /user\.org\.name/);
	assert.match(mobile, /\{status\}/);
	assert.match(mobile, /Change password/);
	assert.match(mobile, /aria-expanded=\{pwOpen\}/);
	assert.match(mobile, /Sign out/);
	// Closes on Escape and on a pointer down outside the menu.
	assert.match(mobile, /e\.key === "Escape"/);
	assert.match(mobile, /addEventListener\("pointerdown"/);
	assert.match(mobile, /!root\.contains\(e\.target as Node\)/);
});

test("mobile shell CSS: tabs wrap within the viewport, touch targets, menu fits the screen", () => {
	const shell = css.slice(css.indexOf("/* --- mobile shell"));
	assert.match(shell, /@media \(max-width: 640px\)/);
	assert.match(shell, /\.dash-tabs \{[^}]*max-width: 100%[^}]*flex-wrap: wrap/);
	assert.match(shell, /\.dash-tab \{[^}]*min-height: 2\.5rem/);
	assert.match(shell, /\.brand \.sub \{ display: none; \}/);
	assert.match(shell, /\.btn \{ min-height: 2\.5rem; \}/);
	assert.match(css, /\.topbar-menu__panel \{[^}]*width: min\(20rem, calc\(100vw - 2 \* var\(--space-4\)\)\)/);
	assert.match(css, /\.topbar-menu__button \{[^}]*width: 2\.5rem;[^}]*height: 2\.5rem;/);
});

test("access screens have no fixed widths wider than a 390px phone", () => {
	const blocks = [
		...css.matchAll(/\.(auth-[\w-]+|device-approval-[\w-]+)[^{]*\{([^}]*)\}/g),
	];
	assert.ok(blocks.length > 10);
	for (const [, , body] of blocks) {
		for (const m of body.matchAll(/(?:^|[;\s])(?:min-)?width:\s*(\d+(?:\.\d+)?)(px|rem)/g)) {
			const px = Number(m[1]) * (m[2] === "rem" ? 16 : 1);
			assert.ok(px <= 390, `fixed width ${m[0].trim()} in an access-screen rule`);
		}
	}
	assert.match(css, /\.auth-card \{[^}]*width: 100%;[^}]*max-width: 24rem;/);
	assert.match(css, /\.device-approval-card \{[^}]*width: min\(100%, 31rem\)/);
});
