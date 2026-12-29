// Which language the public page is in. Order: ?lang=, then the cookie the page
// sets when the visitor picks a language, then the browser's Accept-Language
// (Spanish for es-*, English for everything else).
import { LANGUAGES } from './assets/access-rules.mjs';

/** Cookie written by the page's language selector (page.js). Holds only "es" or "en". */
export const LANGUAGE_COOKIE = 'target_lang';

/** Used when the browser sends no usable Accept-Language. */
export const DEFAULT_LANGUAGE = 'en';

/** "es" or "en" for a raw value, or null for anything else. */
export function normalizeLanguage(value) {
  if (typeof value !== 'string') return null;
  const lang = value.trim().toLowerCase();
  return LANGUAGES.includes(lang) ? lang : null;
}

/** The language stored in a Cookie header, or null. */
export function cookieLanguage(cookieHeader) {
  if (typeof cookieHeader !== 'string') return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === LANGUAGE_COOKIE) return normalizeLanguage(part.slice(eq + 1));
  }
  return null;
}

/** "es" when the browser's most preferred language is Spanish, else "en". */
export function browserLanguage(acceptLanguage) {
  if (typeof acceptLanguage !== 'string') return DEFAULT_LANGUAGE;
  const preferred = acceptLanguage
    .split(',')
    .map((item, index) => {
      const [tag, ...params] = item.trim().split(';');
      const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      const q = qParam ? Number(qParam.slice(2)) : 1;
      return { tag: tag.trim().toLowerCase(), q: Number.isFinite(q) ? q : 0, index };
    })
    .filter((item) => item.tag && item.tag !== '*' && item.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)[0];
  if (!preferred) return DEFAULT_LANGUAGE;
  return preferred.tag.split('-')[0] === 'es' ? 'es' : 'en';
}

/**
 * The page's language for one request. `query` is the value of ?lang, `cookieHeader`
 * the raw Cookie header, `acceptLanguage` the raw Accept-Language header.
 */
export function chooseLanguage({ query, cookieHeader, acceptLanguage } = {}) {
  return normalizeLanguage(query) ?? cookieLanguage(cookieHeader) ?? browserLanguage(acceptLanguage);
}
