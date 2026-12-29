// The files that make the project open source are true: the LICENSE is the MIT text with its copyright line,
// package.json names the license and stays private, the README has the commands of the own server, the link steps,
// both variables, the Contributing and License sections and no broken link, CONTRIBUTING names only commands that
// exist, render.yaml has CONTACT_TO_EMAIL without a value, and the fonts keep their OFL texts. Run with:
//   node --test test/open-source-files.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = new URL("..", import.meta.url).pathname;
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

/** The anchor GitHub gives a heading. */
const anchorOf = (heading) =>
	heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s-]/gu, "")
		.replace(/\s/g, "-");

test("LICENSE is the standard MIT text with the copyright line, and nothing else of a person", () => {
	const text = read("LICENSE");
	assert.equal(text.split("\n")[0], "MIT License");
	assert.ok(text.includes("\nCopyright (c) 2026 EnmaSuamkf\n"), "the copyright line");
	assert.equal((text.match(/Copyright/g) ?? []).length, 1, "one copyright line");
	assert.ok(text.includes("Permission is hereby granted, free of charge, to any person obtaining a copy"));
	assert.ok(text.includes('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND'));
	assert.ok(text.trimEnd().endsWith("SOFTWARE."));
});

test("package.json says MIT and stays private", () => {
	const pkg = JSON.parse(read("package.json"));
	assert.equal(pkg.license, "MIT");
	assert.equal(pkg.private, true);
});

test("the README has exactly the own-server commands of the public page, in order", () => {
	const readme = read("README.md");
	const block = [
		"git clone https://github.com/EnmaSuamkf/target-server.git",
		"cd target-server",
		"npm ci",
		"npm run ui:install",
		"export TARGET_DEVICE_LINKING_MODE=optional",
		"npm start",
	];
	assert.ok(readme.includes(`\`\`\`bash\n${block.join("\n")}\n\`\`\``), "the code block of the commands");
	assert.match(readme, /The server listens at http:\/\/127\.0\.0\.1:8900/);
	assert.match(readme, /Settings → \*\*Optional server connection\*\* → \*\*Connect with\s+my server\*\*, and enter the address of your server, `http:\/\/127\.0\.0\.1:8900`/);
});

test("the README names the two variables in its table, and both are described", () => {
	const readme = read("README.md");
	assert.match(readme, /\| `TARGET_LANDING` \| on only for `targetworkflows\.com` \| `1` turns the \[public page\]/);
	assert.match(readme, /\| `CONTACT_TO_EMAIL` \| _\(empty\)_ \| Where the access requests of the public page are mailed/);
});

test("the README is open source near the top, and has Contributing and License sections", () => {
	const readme = read("README.md");
	const open = readme.indexOf("## Open source");
	assert.ok(open > 0 && open < 1200, "the open source paragraph is near the top");
	assert.match(readme.slice(open, open + 600), /open source under the \[MIT License\]\(LICENSE\)/);
	assert.match(readme, /\n## Contributing\n/);
	assert.match(readme, /\n## License\n/);
	assert.match(readme, /SIL Open Font License 1\.1/, "the fonts keep their license");
});

test("every internal link of the README and of CONTRIBUTING lands on a heading that exists", () => {
	for (const file of ["README.md", "CONTRIBUTING.md"]) {
		const text = read(file);
		const anchors = new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => anchorOf(m[1])));
		for (const [, target] of text.matchAll(/\]\(#([^)]+)\)/g)) {
			assert.ok(anchors.has(target), `${file} links to #${target}, which is no heading`);
		}
	}
	const contributing = read("CONTRIBUTING.md");
	assert.ok(contributing.includes("(README.md#run-it-on-your-own-machine)"));
	const readme = read("README.md");
	assert.ok(readme.includes("(CONTRIBUTING.md)") && readme.includes("(LICENSE)") && readme.includes("(landing/README.md)"));
	for (const file of ["LICENSE", "CONTRIBUTING.md", "landing/README.md", "landing/assets/fonts/fonts.css"]) {
		assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} exists`);
	}
});

test("CONTRIBUTING names only commands that exist here", () => {
	const contributing = read("CONTRIBUTING.md");
	const scripts = JSON.parse(read("package.json")).scripts;
	const named = [...contributing.matchAll(/^npm (?:run )?([\w:.-]+)/gm)].map((m) => m[1]);
	assert.ok(named.length >= 6, "the commands are named");
	for (const command of named) {
		if (command === "ci" || command === "test") continue; // built-in npm commands
		assert.ok(scripts[command], `npm run ${command} exists in package.json`);
	}
	assert.match(contributing, /npm run typecheck/);
	assert.match(contributing, /npm test/);
	assert.match(contributing, /npm run build/);
	assert.match(contributing, /node --test test\/<file>\.test\.mjs/);
	assert.ok(fs.existsSync(path.join(ROOT, "test/landing-page.test.mjs")), "the example file exists");
});

test("render.yaml has CONTACT_TO_EMAIL with sync: false and no value, and no TARGET_LANDING", () => {
	const yaml = read("render.yaml");
	assert.match(yaml, /- key: CONTACT_TO_EMAIL\n\s+sync: false\n/, "CONTACT_TO_EMAIL without a value");
	assert.doesNotMatch(yaml, /CONTACT_TO_EMAIL[^\n]*\n\s+value:/, "no value for CONTACT_TO_EMAIL");
	assert.doesNotMatch(yaml, /TARGET_LANDING/, "TARGET_LANDING is not needed in the blueprint");
	assert.match(yaml, /# Where the access requests of the public page are mailed/, "the comment");
});

test("the fonts of the public page keep their three OFL license texts", () => {
	for (const file of ["OFL-bricolagegrotesque.txt", "OFL-ibmplexmono.txt", "OFL-ibmplexsans.txt"]) {
		const text = read(path.join("landing/assets/fonts", file));
		assert.match(text, /SIL OPEN FONT LICENSE Version 1\.1/i, `${file} is the OFL 1.1 text`);
	}
});
