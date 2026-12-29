// Rules of the access form, shared by the browser (page.js) and the server
// (POST /api/access-requests). One place: change a limit here and both sides follow.
// Pure ESM with no Node or browser APIs, so both can import it unchanged.

/** Languages the page and the access request accept. */
export const LANGUAGES = Object.freeze(['es', 'en']);

/** The hidden field that only robots fill. A filled one gets 200 and nothing is sent. */
export const HONEYPOT_FIELD = 'website';

/** Longest body the endpoint reads (answer 413 above it). */
export const ACCESS_BODY_LIMIT_BYTES = 16 * 1024;

/** Length limits count code points, not UTF-16 units. */
export const ACCESS_FIELDS = Object.freeze({
  name: { max: 100, oneLine: true, required: true },
  business: { max: 120, oneLine: true, required: true },
  email: { max: 254, oneLine: true, required: true, kind: 'email' },
  phone: { max: 40, oneLine: true, required: false, kind: 'phone' },
  use: { max: 2000, oneLine: false, required: true },
});

// One-line fields refuse every control character, line separators included,
// because a line break would add headers to the mail. `use` may keep \n, \r and \t.
const CONTROL_ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const CONTROL_MULTI_LINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
// Only what every mail server accepts, so that an address accepted here is never refused later as a Reply-To:
// no comma, no angle brackets, no quotes, no spaces. The local part is at most 64 characters long.
const EMAIL =
  /^(?!.{65,}@)[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/i;
// Digits, spaces and the signs + ( ) . - only, with at least six digits. The sign + may stand anywhere, as the
// message the page shows for a wrong phone says: (+34) 600 123 456 is a phone.
const PHONE = /^(?=(?:[^0-9]*[0-9]){6})[0-9+ ()./-]+$/;

const lengthOf = (text) => Array.from(text).length;

/**
 * Checks one access request. Returns `{ ok, errors, value }`, where `errors` maps
 * each wrong field to "required" | "invalid" | "tooLong", and `value` holds the
 * trimmed fields when all of them pass. A filled honeypot returns
 * `{ ok: true, honeypot: true }`, which the caller answers 200 without sending.
 */
export function checkAccessRequest(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const trap = src[HONEYPOT_FIELD];
  if (trap !== undefined && trap !== null && String(trap).trim() !== '') {
    return { ok: true, honeypot: true, errors: {}, value: {} };
  }

  const errors = {};
  const value = {};
  for (const [name, rule] of Object.entries(ACCESS_FIELDS)) {
    const raw = src[name];
    if (raw !== undefined && raw !== null && typeof raw !== 'string') {
      errors[name] = 'invalid';
      continue;
    }
    const text = (raw ?? '').trim();
    if (text === '') {
      if (rule.required) errors[name] = 'required';
      value[name] = '';
      continue;
    }
    if ((rule.oneLine ? CONTROL_ONE_LINE : CONTROL_MULTI_LINE).test(text)) {
      errors[name] = 'invalid';
      continue;
    }
    if (lengthOf(text) > rule.max) {
      errors[name] = 'tooLong';
      continue;
    }
    if (rule.kind === 'email' && !EMAIL.test(text)) errors[name] = 'invalid';
    if (rule.kind === 'phone' && !PHONE.test(text)) errors[name] = 'invalid';
    value[name] = text;
  }

  const language = src.language;
  if (language === undefined || language === null || language === '') {
    errors.language = 'required';
  } else if (!LANGUAGES.includes(language)) {
    errors.language = 'invalid';
  } else {
    value.language = language;
  }

  return { ok: Object.keys(errors).length === 0, errors, value };
}
