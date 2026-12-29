// The public page (landing/): both languages complete, metadata, the true texts, the
// form's messages, the shared access rules, the language choice, and no load from
// another host. Run with: node --test test/landing-page.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  renderLandingPage,
  PRIVACY_TEXT,
  REPO_URL,
  SERVER_REPO_URL,
  LICENSE_URL,
  CONTRIBUTING_URL,
  ASSETS_PATH,
} from '../landing/page.mjs';
import { chooseLanguage, cookieLanguage, browserLanguage, LANGUAGE_COOKIE } from '../landing/lang.mjs';
import { checkAccessRequest, ACCESS_FIELDS, ACCESS_BODY_LIMIT_BYTES, LANGUAGES } from '../landing/assets/access-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LANDING = path.join(ROOT, 'landing');
const ASSETS = path.join(LANDING, 'assets');
const BASE = 'https://targetworkflows.com';
const MAX_FILE_BYTES = 200 * 1024;

function render(lang, extra = {}) {
  const collect = [];
  const html = renderLandingPage({ lang, baseUrl: BASE, collect, ...extra });
  return { html, collect };
}

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

/** The local path (under /landing/assets/) a URL names, or null for other URLs. */
function localFileOf(url) {
  if (!url.startsWith(`${ASSETS_PATH}/`)) return null;
  return path.join(ASSETS, url.slice(ASSETS_PATH.length + 1).split(/[?#]/)[0]);
}

test('every text the page uses is written in both languages', () => {
  const es = render('es');
  const en = render('en');
  assert.equal(es.collect.length, en.collect.length, 'both languages go through the same texts');
  assert.ok(es.collect.length > 150, `the page has ${es.collect.length} texts`);
  for (const [i, [textEs, textEn]] of es.collect.entries()) {
    assert.ok(String(textEs).trim() !== '', `text ${i} is empty in Spanish`);
    assert.ok(String(textEn).trim() !== '', `text ${i} is empty in English`);
    assert.ok(!String(textEs).includes('undefined') && !String(textEn).includes('undefined'), `text ${i} has undefined`);
  }
  for (const lang of ['es', 'en']) {
    const { html } = render(lang);
    assert.ok(!/undefined|\[object Object\]|NaN/.test(html), `${lang} page has no stray value`);
  }
});

test('each language page is in its own language, and the page has every section', () => {
  const sections = ['pasos', 'targets', 'agentes', 'revision', 'recovery', 'autonomia', 'coste', 'mcp', 'servidor', 'opensource', 'acceso', 'empezar'];
  const es = render('es').html;
  const en = render('en').html;
  assert.match(es, /<html lang="es">/);
  assert.match(en, /<html lang="en">/);
  assert.ok(es.includes('Tu próxima funcionalidad es un <em>workflow</em>, no un prompt.'));
  assert.ok(en.includes('Your next feature is a <em>workflow</em>, not a prompt.'));
  for (const id of sections) {
    assert.ok(es.includes(`id="${id}"`), `Spanish page has #${id}`);
    assert.ok(en.includes(`id="${id}"`), `English page has #${id}`);
  }
  assert.ok(!es.includes('Your next feature'), 'the Spanish page does not carry the English headline');
  assert.ok(!en.includes('Tu próxima funcionalidad'), 'the English page does not carry the Spanish headline');
});

test('the approved design has its 23 screenshots, all of them referenced and present', () => {
  const images = fs.readdirSync(path.join(ASSETS, 'img')).filter((f) => f.endsWith('.webp'));
  assert.equal(images.length, 23);
  for (const lang of ['es', 'en']) {
    const html = render(lang).html;
    const used = new Set([...html.matchAll(/<img src="\/landing\/assets\/img\/([^"]+)"/g)].map((m) => m[1]));
    assert.deepEqual([...used].sort(), [...images].sort(), `${lang} page uses every screenshot once`);
    const imgTags = [...html.matchAll(/<img [^>]*>/g)].map((m) => m[0]);
    for (const tag of imgTags) {
      assert.match(tag, /alt="[^"]+"/, 'every screenshot has an alt text');
      assert.match(tag, /width="1440" height="900"/, 'every screenshot states its size');
    }
  }
});

test('the proposal notes, its footer and the form message that sends nothing are gone', () => {
  for (const lang of ['es', 'en']) {
    const html = render(lang).html;
    for (const forbidden of [
      'Notas de la propuesta',
      'Lo decidido y lo que falta',
      'Propuesta de página',
      'propuesta',
      'Propuesta',
      'proposal',
      'Proposal',
      'no envía nada',
      'todavía no envía',
      'does not send anything',
      'does not send',
      'class="notes"',
      'class="end"><div class="wrap">Propuesta',
    ]) {
      assert.ok(!html.includes(forbidden), `${lang} page does not contain "${forbidden}"`);
    }
  }
});

test('metadata: title, description, canonical, Open Graph, hreflang', () => {
  const es = render('es').html;
  const en = render('en').html;
  assert.match(es, /<title>Target y target-server<\/title>/);
  assert.match(en, /<title>Target and target-server<\/title>/);
  assert.match(es, /<meta name="description" content="[^"]+">/);
  assert.match(en, /<meta name="description" content="[^"]+">/);
  assert.match(es, /<link rel="canonical" href="https:\/\/targetworkflows\.com\/">/);
  assert.match(en, /<link rel="canonical" href="https:\/\/targetworkflows\.com\/">/);
  for (const html of [es, en]) {
    assert.match(html, /<meta property="og:title" content="[^"]+">/);
    assert.match(html, /<meta property="og:description" content="[^"]+">/);
    assert.match(html, /<meta property="og:url" content="https:\/\/targetworkflows\.com\/">/);
    assert.match(html, /<meta property="og:image" content="https:\/\/targetworkflows\.com\/landing\/assets\/img\/all-workflows\.webp">/);
    assert.match(html, /<meta property="og:image:alt" content="[^"]+">/);
    assert.match(html, /<link rel="alternate" hreflang="es" href="https:\/\/targetworkflows\.com\/\?lang=es">/);
    assert.match(html, /<link rel="alternate" hreflang="en" href="https:\/\/targetworkflows\.com\/\?lang=en">/);
    assert.match(html, /<link rel="alternate" hreflang="x-default" href="https:\/\/targetworkflows\.com\/">/);
  }
  assert.match(en, /<meta property="og:locale" content="en_US">/);
  assert.match(es, /<meta property="og:locale" content="es_ES">/);
  const custom = renderLandingPage({ lang: 'en', baseUrl: 'http://127.0.0.1:8990/' });
  assert.match(custom, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:8990\/">/, 'the canonical follows the server address');
});

test('the header has the log-in button, and the footer the links the page names', () => {
  for (const lang of ['es', 'en']) {
    const html = render(lang).html;
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
    const footer = html.slice(html.indexOf('<footer class="end">'), html.indexOf('</footer>', html.indexOf('<footer class="end">')));
    assert.match(header, /<a class="login" href="\/login">/, `${lang} header has the log-in link`);
    assert.match(footer, /href="\/login"/);
    assert.ok(footer.includes(`href="${REPO_URL}"`));
    assert.ok(footer.includes(`href="${SERVER_REPO_URL}"`));
    assert.ok(footer.includes(`href="${LICENSE_URL}"`));
    assert.ok(footer.includes(`href="${CONTRIBUTING_URL}"`));
  }
  assert.equal(LICENSE_URL, 'https://github.com/EnmaSuamkf/target/blob/main/LICENSE');
  assert.equal(CONTRIBUTING_URL, 'https://github.com/EnmaSuamkf/target/blob/main/CONTRIBUTING.md');
});

test('the commands on the page are exactly the fixed ones', () => {
  for (const lang of ['es', 'en']) {
    const html = render(lang).html;
    assert.ok(html.includes('git clone https://github.com/EnmaSuamkf/target.git\ncd target\nnpm run target:install\nnpm start</pre>'), `${lang}: hub commands`);
    assert.ok(
      html.includes('git clone https://github.com/EnmaSuamkf/target-server.git\ncd target-server\nnpm ci\nnpm run ui:install\nexport TARGET_DEVICE_LINKING_MODE=optional\nnpm start</pre>'),
      `${lang}: own server commands`
    );
    assert.ok(html.includes('http://127.0.0.1:8893') && html.includes('http://127.0.0.1:8900'));
  }
});

test('the privacy text under the form is exact in both languages', () => {
  assert.equal(PRIVACY_TEXT.es, 'Usamos estos datos solo para responderte. Llegan por correo al equipo de Target a través de Resend y no se guardan en la base de datos del servidor. Para evitar abusos contamos los envíos de cada conexión durante una hora, sin guardar la dirección.');
  assert.equal(PRIVACY_TEXT.en, "We only use this data to reply to you. It reaches the Target team by email through Resend and is not stored in the server's database. To prevent abuse we count the requests from each connection for one hour, without storing the address.");
  assert.ok(render('es').html.includes(`<p class="privacy">${PRIVACY_TEXT.es}</p>`));
  assert.ok(render('en').html.includes(`<p class="privacy">${PRIVACY_TEXT.en}</p>`));
});

test('the form: fields, limits and labels match the shared rules', () => {
  const html = render('es').html;
  for (const [name, rule] of Object.entries(ACCESS_FIELDS)) {
    const input = name === 'use'
      ? html.match(/<textarea id="f-use"[^>]*>/)[0]
      : html.match(new RegExp(`<input id="f-${name}"[^>]*>`))[0];
    assert.ok(input.includes(`name="${name}"`), `${name} field is named ${name}`);
    assert.ok(input.includes(`maxlength="${rule.max}"`), `${name} field has maxlength ${rule.max}`);
    assert.ok(html.includes(`<label for="f-${name}">`), `${name} has a label`);
  }
  assert.match(html, /<form class="form" id="access-form" novalidate method="post" action="\/api\/access-requests">/, "the form has its method and action: a submit before the script never puts the data in the URL");
  assert.match(html, /<button class="btn" type="submit" disabled>/, "the submit button waits for the script");
  assert.match(html, /<input id="f-website" name="website" type="text" tabindex="-1" autocomplete="off">/, 'the hidden website field is there');
  assert.match(html, /<div class="trap" aria-hidden="true">/);
});

test('the form messages exist in both languages, for every error, success, limit and server error', () => {
  for (const lang of ['es', 'en']) {
    const html = render(lang).html;
    const match = html.match(/<script type="application\/json" id="landing-data">([\s\S]*?)<\/script>/);
    assert.ok(match, `${lang} page embeds its texts`);
    const data = JSON.parse(match[1]);
    assert.equal(data.lang, lang);
    assert.equal(data.cookie, LANGUAGE_COOKIE);
    for (const field of ['name', 'business', 'email', 'use']) {
      assert.ok(data.form.fields[field].required, `${lang}: ${field} required`);
      assert.ok(data.form.fields[field].tooLong, `${lang}: ${field} tooLong`);
    }
    assert.ok(data.form.fields.email.invalid, `${lang}: email invalid`);
    assert.ok(data.form.fields.phone.invalid && data.form.fields.phone.tooLong, `${lang}: phone messages`);
    assert.ok(data.form.fields.name.invalid && data.form.fields.business.invalid, `${lang}: one-line invalid messages`);
    for (const code of ['visitor_limit', 'daily_limit', 'unavailable', 'network', 'generic']) {
      assert.ok(data.form.server[code], `${lang}: server message ${code}`);
    }
    assert.ok(data.form.sent.includes('{email}'), `${lang}: success names the address`);
    assert.ok(data.form.check && data.form.sending, `${lang}: summary and sending texts`);
    for (const [field, messages] of Object.entries(data.form.fields)) {
      for (const [code, text] of Object.entries(messages)) {
        assert.ok(String(text).trim() !== '', `${lang}: ${field}.${code} is not empty`);
      }
    }
  }
  const esData = JSON.parse(render('es').html.match(/id="landing-data">([\s\S]*?)<\/script>/)[1]);
  const enData = JSON.parse(render('en').html.match(/id="landing-data">([\s\S]*?)<\/script>/)[1]);
  assert.deepEqual(Object.keys(esData.form.fields), Object.keys(enData.form.fields), 'the same fields in both languages');
  assert.deepEqual(Object.keys(esData.form.server), Object.keys(enData.form.server), 'the same server messages in both languages');
  assert.equal(esData.form.fields.name.tooLong, 'Usa como máximo 100 caracteres.');
  assert.equal(enData.form.fields.name.tooLong, 'Use at most 100 characters.');
  assert.equal(enData.form.fields.use.tooLong, 'Use at most 2000 characters.');
});

test('the replay of the run keeps every state inside the page data, in the page language', () => {
  const html = render('en').html;
  const data = JSON.parse(html.match(/id="landing-data">([\s\S]*?)<\/script>/)[1]);
  for (const [index, state, hold, text] of data.replay) {
    assert.ok(index >= 0 && index <= 9, 'a node index of the track');
    assert.ok(['running', 'done', 'judging', 'failed', 'recovering'].includes(state));
    assert.ok(Number.isInteger(hold) && hold >= 0);
    assert.ok(text === null || text.length > 0);
  }
  assert.ok(data.replay.some(([, , , text]) => text && text.includes('Claude Opus')), 'the English run line is there');
  assert.ok(html.match(/data-state="done"/g).length >= 10, 'without JavaScript the track shows its finished state');
});

test('nothing loads from another host: every resource of the page is local', () => {
  for (const lang of ['es', 'en']) {
    const html = render(lang).html;
    const attributes = [...html.matchAll(/<(img|script|link)\b[^>]*?\s(src|href)="([^"]*)"[^>]*>/g)];
    for (const [tag, kind, tagName, value] of attributes.map((m) => [m[0], m[2], m[1], m[3]])) {
      if (tagName === 'link' && /rel="(canonical|alternate)"/.test(tag)) continue;
      // data: URLs (the inline favicon) carry their bytes; no request leaves for them.
      if (value.startsWith('data:')) continue;
      assert.ok(value.startsWith('/') && !value.startsWith('//'), `${lang}: <${tagName} ${kind}="${value}"> is a local path`);
    }
    for (const [, url] of html.matchAll(/<a [^>]*href="(https?:\/\/[^"]+)"/g)) {
      assert.ok(url.startsWith('https://github.com/EnmaSuamkf/'), `${lang}: external link ${url} goes to the project`);
    }
    assert.ok(!/url\(\s*['"]?https?:/.test(html), 'no CSS url from another host in the page');
  }
  for (const file of listFiles(ASSETS).filter((f) => /\.(css|js|mjs)$/.test(f))) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!/https?:\/\//.test(text), `${path.relative(ROOT, file)} names no other host`);
    assert.ok(!/@import\s+url\((?!['"]?\.)/.test(text), `${path.relative(ROOT, file)} imports nothing remote`);
  }
});

test('every local file the page names exists', () => {
  for (const lang of ['es', 'en']) {
    const html = render(lang).html;
    const named = new Set();
    for (const match of html.matchAll(/(?:src|href|content)="(\/landing\/[^"]+)"/g)) named.add(match[1]);
    // The og:image is an absolute URL on the same server: check its local part.
    named.add(`${ASSETS_PATH}/img/all-workflows.webp`);
    for (const url of named) {
      const file = localFileOf(url);
      assert.ok(file && fs.existsSync(file), `${lang}: ${url} exists`);
    }
  }
  const cssFiles = listFiles(ASSETS).filter((f) => f.endsWith('.css'));
  for (const file of cssFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [, target] of text.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), target)), `${path.relative(ROOT, file)} names ${target}, which exists`);
    }
  }
  assert.ok(fs.existsSync(path.join(ASSETS, 'access-rules.mjs')), 'the browser script can import the shared rules');
});

test('the fonts are local and travel with their OFL licenses', () => {
  const fontsCss = fs.readFileSync(path.join(ASSETS, 'fonts', 'fonts.css'), 'utf8');
  const faces = [...fontsCss.matchAll(/url\(([^)]+)\) format\('woff2'\)/g)].map((m) => m[1]);
  assert.ok(faces.length >= 6);
  for (const face of faces) assert.ok(fs.existsSync(path.join(ASSETS, 'fonts', face)), `${face} exists`);
  for (const license of ['OFL-bricolagegrotesque.txt', 'OFL-ibmplexmono.txt', 'OFL-ibmplexsans.txt']) {
    assert.ok(fs.existsSync(path.join(ASSETS, 'fonts', license)), `${license} exists`);
    assert.match(fs.readFileSync(path.join(ASSETS, 'fonts', license), 'utf8'), /SIL OPEN FONT LICENSE/i);
  }
});

test('no file under landing/ is over 200 KB', () => {
  for (const file of listFiles(LANDING)) {
    const size = fs.statSync(file).size;
    assert.ok(size <= MAX_FILE_BYTES, `${path.relative(ROOT, file)} is ${size} bytes`);
  }
});

test('the browser script is valid JavaScript', () => {
  const result = spawnSync(process.execPath, ['--check', path.join(ASSETS, 'page.js')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('the form controls have labels, and the page says why the form needs JavaScript', () => {
  const html = render('es').html;
  for (const id of ['f-name', 'f-business', 'f-email', 'f-phone', 'f-use', 'f-website']) {
    assert.ok(html.includes(`for="${id}"`), `${id} has a label`);
  }
  assert.match(html, /<noscript><p class="form-foot">Para enviar esta solicitud necesitas JavaScript/);
});

test('the language choice: query, then cookie, then the browser language', () => {
  assert.equal(chooseLanguage({ query: 'en', cookieHeader: 'target_lang=es', acceptLanguage: 'es-ES' }), 'en');
  assert.equal(chooseLanguage({ query: 'fr', cookieHeader: 'target_lang=es', acceptLanguage: 'en-US' }), 'es');
  assert.equal(chooseLanguage({ query: null, cookieHeader: 'a=1; target_lang=en', acceptLanguage: 'es-ES' }), 'en');
  assert.equal(chooseLanguage({ query: null, cookieHeader: 'target_lang=xx', acceptLanguage: 'es-ES' }), 'es');
  assert.equal(chooseLanguage({}), 'en');
  assert.equal(chooseLanguage({ query: 'ES' }), 'es', 'the query is not case sensitive');
  assert.equal(cookieLanguage('x=1; target_lang=es; y=2'), 'es');
  assert.equal(cookieLanguage(undefined), null);
  assert.equal(browserLanguage('es-ES,es;q=0.9,en;q=0.8'), 'es');
  assert.equal(browserLanguage('en-US,es;q=0.5'), 'en');
  assert.equal(browserLanguage('fr-FR, es;q=0.5'), 'en', 'Spanish is chosen only when it is the first language');
  assert.equal(browserLanguage('es;q=0.1, en;q=0.9'), 'en');
  assert.equal(browserLanguage('*'), 'en');
  assert.equal(browserLanguage(undefined), 'en');
  assert.deepEqual([...LANGUAGES], ['es', 'en']);
});

test('the shared access rules: required, limits, line breaks, formats, language and the honeypot', () => {
  const valid = {
    name: '  Ana Ruiz  ',
    business: 'Taller Norte',
    email: 'ana@example.com',
    phone: '+34 600 123 456',
    use: 'Un backoffice con agentes.\nDos líneas.',
    language: 'es',
  };
  const ok = checkAccessRequest(valid);
  assert.equal(ok.ok, true);
  assert.equal(ok.value.name, 'Ana Ruiz');
  assert.equal(ok.value.use, 'Un backoffice con agentes.\nDos líneas.', 'the request may keep line breaks in its long text');

  const empty = checkAccessRequest({ language: 'en' });
  assert.deepEqual(empty.errors, { name: 'required', business: 'required', email: 'required', use: 'required' }, 'phone is optional');

  const long = (n) => 'ñ'.repeat(n);
  assert.equal(checkAccessRequest({ ...valid, name: long(100) }).ok, true, 'a name of 100 is allowed');
  assert.equal(checkAccessRequest({ ...valid, name: long(101) }).errors.name, 'tooLong');
  assert.equal(checkAccessRequest({ ...valid, business: long(121) }).errors.business, 'tooLong');
  assert.equal(checkAccessRequest({ ...valid, email: `${'a'.repeat(250)}@x.com` }).errors.email, 'tooLong');
  assert.equal(checkAccessRequest({ ...valid, phone: '1'.repeat(41) }).errors.phone, 'tooLong');
  assert.equal(checkAccessRequest({ ...valid, use: 'x'.repeat(2001) }).errors.use, 'tooLong');

  assert.equal(checkAccessRequest({ ...valid, name: 'Ana\nBcc: spam@example.com' }).errors.name, 'invalid', 'a line break in the name');
  assert.equal(checkAccessRequest({ ...valid, email: 'ana@example.com\r\nBcc: x@example.com' }).errors.email, 'invalid', 'a line break in the e-mail');
  assert.equal(checkAccessRequest({ ...valid, business: 'A\u2028B' }).errors.business, 'invalid');
  assert.equal(checkAccessRequest({ ...valid, use: 'A\u0007B' }).errors.use, 'invalid', 'a bell character in the long text');

  assert.equal(checkAccessRequest({ ...valid, email: 'ana@@example' }).errors.email, 'invalid');
  assert.equal(checkAccessRequest({ ...valid, email: 'ana@example.c' }).errors.email, 'invalid');
  assert.equal(checkAccessRequest({ ...valid, phone: 'llama-me' }).errors.phone, 'invalid');
  assert.equal(checkAccessRequest({ ...valid, phone: '12345' }).errors.phone, 'invalid', 'at least six digits');

  assert.equal(checkAccessRequest({ ...valid, language: 'fr' }).errors.language, 'invalid');
  assert.equal(checkAccessRequest({ ...valid, language: undefined }).errors.language, 'required');
  assert.equal(checkAccessRequest({ ...valid, name: 42 }).errors.name, 'invalid', 'a value that is not text');

  const trap = checkAccessRequest({ ...valid, website: 'http://spam.example' });
  assert.deepEqual([trap.ok, trap.honeypot], [true, true], 'a filled honeypot is accepted and sends nothing');
  assert.equal(checkAccessRequest({ ...valid, website: '   ' }).honeypot, undefined, 'a blank honeypot is not a robot');

  assert.equal(checkAccessRequest(null).ok, false);
  assert.equal(ACCESS_BODY_LIMIT_BYTES, 16 * 1024);
});

test("the phone rule takes the shapes that the message allows: the sign + may stand anywhere", async () => {
  const { checkAccessRequest } = await import("../landing/assets/access-rules.mjs");
  const base = { name: "QA", business: "QA", email: "qa@example.com", use: "QA", language: "es" };
  for (const phone of ["(+34) 600 123 456", "(+1) 415-555-0100", "+34 600 123 456", "+44 (0)20 7946 0958"]) {
    assert.equal(checkAccessRequest({ ...base, phone }).ok, true, phone);
  }
  for (const phone of ["llama-me", "12345", "+-()", "(+)"]) {
    assert.equal(checkAccessRequest({ ...base, phone }).errors.phone, "invalid", phone);
  }
});

test("the text colours of the page meet WCAG AA on white: the labels that failed the QA contrast check now pass", () => {
	const css = fs.readFileSync(path.join(ASSETS, "page.css"), "utf8");
	const luminance = (hex) => {
		const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
		return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
	};
	const ratio = (hex) => (1.05) / (luminance(hex) + 0.05);
	const ctx = css.match(/\.node\[data-kind="ctx"\]\{--k:(#[0-9a-f]{6})\}/i);
	const dial = css.match(/\.dial-ends > span:last-child\{color:(#[0-9a-f]{6})\}/i);
	assert.ok(ctx, "the context label has its colour in the stylesheet");
	assert.ok(dial, "the dial label has its colour in the stylesheet");
	assert.ok(ratio(ctx[1]) >= 4.5, `the context label is ${ratio(ctx[1]).toFixed(2)}:1 on white`);
	assert.ok(ratio(dial[1]) >= 4.5, `the dial label is ${ratio(dial[1]).toFixed(2)}:1 on white`);
});
