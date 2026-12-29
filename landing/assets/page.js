// Browser script of the public page. No libraries and no other host: it posts the
// access request to this server only. Its texts come from #landing-data, which
// landing/page.mjs writes in the page's language, so each text is written once.
import { checkAccessRequest, ACCESS_FIELDS } from './access-rules.mjs';

const data = JSON.parse(document.getElementById('landing-data').textContent);

// 0. A visitor who is signed in and came here from outside the site (a link in mail or chat) gets the dashboard.
//    The browser sends the session with this same-site request, so the server answers the dashboard at "/". Only a
//    success moves the visitor: a visitor without a session stays on the page.
fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' })
  .then((response) => {
    if (response.ok) location.replace('/');
  })
  .catch(() => {});

// 1. The language selector is a link that reloads the page in that language.
//    The cookie keeps the choice for the next visit (the server reads it).
document.querySelectorAll('[data-lang-choice]').forEach((link) => {
  link.addEventListener('click', () => {
    const code = link.getAttribute('data-lang-choice');
    document.cookie = `${data.cookie}=${code}; Path=/; Max-Age=31536000; SameSite=Lax`;
  });
});

// 2. The run replay in the hero. It is only decoration: skipped for reduced motion,
//    and without JavaScript the track keeps its finished state.
const track = document.getElementById('track');
if (track && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const nodes = Array.from(track.querySelectorAll('.node'));
  const say = document.getElementById('run-say');
  const steps = data.replay;
  const setState = (node, state) => {
    node.setAttribute('data-state', state);
    node.querySelector('.pill').textContent = state;
  };
  const play = (i) => {
    if (i === 0) nodes.forEach((node) => setState(node, 'pending'));
    const [index, state, hold, text] = steps[i];
    setState(nodes[index], state);
    if (text) say.textContent = text;
    setTimeout(() => play((i + 1) % steps.length), hold);
  };
  setTimeout(() => play(0), 2600);
}

// 3. The access form: checks the fields here first, then posts JSON to the server.
const form = document.getElementById('access-form');
if (form) {
  const status = document.getElementById('form-status');
  const doneBox = document.getElementById('access-done');
  const doneText = document.getElementById('access-done-text');
  const submit = form.querySelector('button[type="submit"]');
  const fieldNames = Object.keys(ACCESS_FIELDS);

  const clearErrors = () => {
    for (const name of fieldNames) {
      const input = form.elements.namedItem(name);
      if (input) input.removeAttribute('aria-invalid');
      document.getElementById(`err-${name}`).textContent = '';
    }
  };

  // Writes each field's message next to it and returns the first wrong field.
  const showErrors = (errors) => {
    let first = null;
    for (const [name, code] of Object.entries(errors)) {
      const input = form.elements.namedItem(name);
      const box = document.getElementById(`err-${name}`);
      const message = data.form.fields[name] && data.form.fields[name][code];
      if (!input || !box || !message) continue;
      box.textContent = message;
      input.setAttribute('aria-invalid', 'true');
      if (!first) first = input;
    }
    return first;
  };

  const showDone = (email) => {
    form.hidden = true;
    doneText.textContent = data.form.sent.replace('{email}', () => email);
    doneBox.hidden = false;
    doneBox.focus();
  };

  // The button is rendered disabled: it is enabled only now, when this handler is attached.
  submit.disabled = false;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors();
    status.textContent = '';
    const body = Object.fromEntries(new FormData(form).entries());
    body.language = data.lang;

    const check = checkAccessRequest(body);
    if (!check.ok) {
      const first = showErrors(check.errors);
      status.textContent = data.form.check;
      if (first) first.focus();
      return;
    }

    submit.disabled = true;
    status.textContent = data.form.sending;
    let sent = false;
    try {
      const response = await fetch('/api/access-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await response.json().catch(() => null);
      if (response.ok && json && json.ok === true) {
        sent = true;
        showDone(body.email);
        return;
      }
      if (response.status === 400 && json && json.errors) {
        const first = showErrors(json.errors);
        status.textContent = data.form.check;
        if (first) first.focus();
        return;
      }
      if (response.status === 429) {
        const daily = json && json.code === 'daily_limit';
        status.textContent = daily ? data.form.server.daily_limit : data.form.server.visitor_limit;
      } else if (response.status === 503) {
        status.textContent = data.form.server.unavailable;
      } else {
        status.textContent = data.form.server.generic;
      }
    } catch (error) {
      status.textContent = data.form.server.network;
    } finally {
      if (!sent) submit.disabled = false;
    }
  });
}
