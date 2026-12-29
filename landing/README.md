# Public page

The page a visitor sees at the root of targetworkflows.com when not signed in. It
explains Target and target-server in Spanish and English, invites people to run both
on their own machine, and offers an access form for the deployed server.

## Where things are

| Path | What it is |
| --- | --- |
| `page.mjs` | The whole page. `renderLandingPage({ lang, baseUrl })` returns the HTML for one language. Every text is a `T(es, en)` call. |
| `lang.mjs` | Which language a request gets: `?lang=`, then the `target_lang` cookie, then `Accept-Language`. |
| `assets/access-rules.mjs` | The access form's rules: field limits, control characters, e-mail and phone formats, the honeypot field. The browser and the server both import it. |
| `assets/page.js` | The browser script: language cookie, run replay, access form. |
| `assets/page.css` | Styles. |
| `assets/fonts/` | Bricolage Grotesque and IBM Plex (woff2, latin) with their OFL license texts. Keep the license texts with the fonts. |
| `assets/img/` | The 23 screenshots of the page, 1440 × 900 WebP. |

There is no build step. The server renders the page from these files on each request;
the modules are loaded when the server starts, so restart the server after a change.

## When the page is served

- On when `TARGET_LANDING=1`; off when `TARGET_LANDING=0`. Without the variable it is on only when the server's public URL has the host `targetworkflows.com`, so another server keeps opening the sign-in page. `server-routes.mjs` holds the rule.
- `/` answers the page to a visitor without a session. A session (including the superuser's), `?auth_error=…` and `?choose_org=…` get the dashboard. An expired, broken, revoked or orphaned cookie is no session. These answers are never cacheable (`Cache-Control: no-store`).
- `/login`, `/setup`, `/reset` and `/link/device/…` are the dashboard app.
- The page's files are served from `/landing/assets/` only for the types in `server-routes.mjs`. With the page off they answer 404, and so does the form's address.

## Changing a text

Find the text in `page.mjs` and change the Spanish and the English strings in the same
`T(...)` call. Do not split a text across the two languages: both must be complete.
The tests check that every text has both languages:

    node --test test/landing-page.test.mjs

## Changing the access form

- Limits, required fields and formats: `assets/access-rules.mjs` (the server uses the same rules).
- Messages for each error, the limit messages and the success text: the `form` object in `page.mjs`.
- The privacy text: `PRIVACY_TEXT` in `page.mjs`. It is the approved wording: change it only with the operator's approval.

## Rules for the page

- It makes no request to another host: fonts, images, styles and scripts come from this server. Links to GitHub are the only things that point outside.
- It claims only what the product does. If a sentence stops being true, change it in both languages with the smallest change that makes it true.
- No personal names in the page, its texts or its tests.

## The access form

- The page sends the form to `POST /api/access-requests` as JSON. The browser (`assets/page.js`) and the server apply the same rules, from `assets/access-rules.mjs`, and the server never trusts the browser.
- The server (`access-request.mjs`) answers, in this order: 403 for another site (`Sec-Fetch-Site`, `Origin`), 413 for a body over 16 KB, 400 for a body that is not a JSON object, 200 and nothing sent for a filled `website` field, 400 with `errors` for the fields, 503 `unavailable` when there is no recipient, 429 `visitor_limit` or `daily_limit`, and then the mail.
- The mail goes to `CONTACT_TO_EMAIL`, or to `TARGET_SUPERUSER_EMAIL` when that is not set, with the visitor's address as `Reply-To`. A request whose mail did not go out does not count.
- The limits are kept in memory: 3 sent requests per visitor per hour, and 20 per UTC day for the whole server. A visitor is the address in `CF-Connecting-IP` (IPv6 by its /64); only a keyed hash of it is kept, and the key dies with the process.
- The handler opens no organization's database and does not touch the activity cache. Its logs say what failed, and nothing about the visitor, the recipient or the key.
- Tests: `test/access-request-api.test.mjs` (real requests and a controlled clock), `test/access-request-units.test.mjs`, and `test/mailer-reply-to.test.mjs` (the Reply-To in each transport).
