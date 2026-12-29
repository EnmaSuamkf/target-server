// The dashboard's sign-in and sign-out address rules (ui/src/components/AuthGate.tsx), as
// source checks like the other UI tests: after signing in from /login (or a setup, reset or
// choose-organization return) the address becomes "/", a device-approval link keeps its own
// address, and signing out reloads "/" so a visitor without a session gets the public page.
// The browser check of the same rules runs in QA after the dashboard is built.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("../ui/src/components/AuthGate.tsx", import.meta.url), "utf8");

test("signing in from /login moves the address to /", () => {
	const block = source.match(/const onSignedIn = useCallback\([\s\S]*?\}, \[applySession, path\]\);/);
	assert.ok(block, "onSignedIn is defined with the path dependency");
	assert.match(block[0], /path === "\/login"/);
	assert.match(block[0], /path === "\/setup"/);
	assert.match(block[0], /path === "\/reset"/);
	assert.match(block[0], /path === "\/"/, "a choose-organization return on / also ends at /");
	assert.match(block[0], /history\.replaceState\(null, "", "\/"\)/);
});

test("a device-approval link keeps its own address after signing in", () => {
	const block = source.match(/const onSignedIn = useCallback\([\s\S]*?\}, \[applySession, path\]\);/)[0];
	assert.doesNotMatch(block, /link\/device/);
	assert.match(source, /const linkMatch = \/\^\\\/link\\\/device\\\/\(\[\^\/\]\+\)\$\/\.exec\(path\);/);
});

test("signing out reloads / so the public page answers a visitor without a session", () => {
	assert.match(source, /onSignOut=\{\(\) => \{ location\.replace\("\/"\); \}\}/);
	assert.doesNotMatch(source, /onSignOut=\{\(\) => \{ applySession\(null\); \}\}/);
});

test("the dashboard's sign-in probe moves a session found at /login to /", () => {
	const probe = source.match(/const probe = useCallback\([\s\S]*?\}, \[applySession\]\);/)?.[0];
	assert.ok(probe, "the probe is there");
	assert.match(probe, /if \(session && location\.pathname === "\/login"\) history\.replaceState\(null, "", "\/"\);/);
});

test("the public page sends a visitor who has a session to the dashboard, and enables its form only when its handler is attached", () => {
	const pageJs = fs.readFileSync(new URL("../landing/assets/page.js", import.meta.url), "utf8");
	assert.match(pageJs, /fetch\('\/api\/auth\/me', \{ credentials: 'same-origin', cache: 'no-store' \}\)/);
	assert.match(pageJs, /if \(response\.ok\) location\.replace\('\/'\);/, "only a success moves the visitor");
	assert.match(pageJs, /submit\.disabled = false;\s*\n\s*form\.addEventListener\('submit'/);
});
