// Loop download delivery (PASSION-001). Buyers of the Benjaire loops get
// their files through private links that expire, with no buyer personal data
// stored anywhere:
//
//   /thanks/<product>?session_id=cs_...  Stripe Payment Link redirect. Reads the
//                                        Checkout Session with a restricted,
//                                        read-only TEST key and lists /dl links.
//   /dl/<token>                          HMAC-signed link (session hash, file
//                                        key, 24 hour expiry), capped downloads,
//                                        streamed from a private R2 bucket.
//   /etsy/<product>/<code>               Rotating access codes for Etsy buyers.
//
// D1 keeps only a keyed hash of the session (or Etsy code), the product and
// counts. Names, emails and session ids are never stored or logged.
//
// No Cloudflare-only imports here, so `node --test` can run every path with a
// local SQLite standing in for D1 and an in-memory bucket for R2.

export const DOWNLOAD_CAP = 20;
export const ETSY_DOWNLOAD_CAP_DEFAULT = 200;
export const TOKEN_TTL_SECONDS = 24 * 60 * 60;
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export const SITE_CAP_KEY = 'site:delivery';

export interface DeliveryFile {
  key: string;
  label: string;
}
export interface DeliveryProduct {
  name: string;
  files: DeliveryFile[];
}

/**
 * What each product unlocks. Placeholder objects until the renders exist;
 * swap the keys once the real files are uploaded to the private bucket.
 * Each product only ever unlocks its own prefix.
 */
export const PRODUCTS: Record<string, DeliveryProduct> = {
  c01: {
    name: 'Collection 01',
    files: [
      { key: 'c01/loop-01-placeholder.mp4', label: 'Loop 01 (placeholder)' },
      { key: 'c01/loop-02-placeholder.mp4', label: 'Loop 02 (placeholder)' },
      { key: 'c01/loop-03-placeholder.mp4', label: 'Loop 03 (placeholder)' },
      { key: 'c01/license.txt', label: 'License' },
    ],
  },
  personal: {
    name: 'Personalized edition',
    files: [
      { key: 'personal/edition-placeholder.mp4', label: 'Personalized loop (placeholder)' },
      { key: 'personal/license.txt', label: 'License' },
    ],
  },
  single: {
    name: 'Single loop',
    files: [
      { key: 'single/loop-placeholder.mp4', label: 'Loop (placeholder)' },
      { key: 'single/license.txt', label: 'License' },
    ],
  },
};

// ─── Minimal platform types (structural, so tests can pass fakes) ──────────

export interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      run(): Promise<unknown>;
    };
  };
}
export interface R2Like {
  get(key: string): Promise<{
    body: ReadableStream;
    size: number;
    httpMetadata?: { contentType?: string };
  } | null>;
}
export interface LimiterLike {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

export interface DeliveryEnv {
  DELIVERY_DB?: D1Like;
  DELIVERY_BUCKET?: R2Like;
  /** Worker secret, 32+ characters. Signs links and keys the stored hashes. */
  DELIVERY_SECRET?: string;
  /** Worker secret: restricted read-only Stripe key. Only rk_test_ is accepted in this build. */
  STRIPE_DELIVERY_KEY?: string;
  /** Public price id → product slug, e.g. {"price_123":"c01"}. Anything else is refused. */
  DELIVERY_PRICES?: unknown;
  /** Worker secret: {"c01":["CODE-A"]}. Replace the secret to rotate. */
  ETSY_CODES?: string;
  /** Optional per-code, per-file download cap for Etsy codes. */
  ETSY_DOWNLOAD_CAP?: string;
  /** Kill switch, same values as CONTACT_PAUSED. */
  DELIVERY_PAUSED?: string;
  CONTACT_LIMITER?: LimiterLike;
  SITE_LIMITER?: LimiterLike;
}

export interface Deps {
  fetch: typeof fetch;
  now: () => number; // milliseconds
  log: (msg: string, detail?: Record<string, unknown>) => void;
}

const defaultDeps: Deps = {
  fetch: (...a) => fetch(...a),
  now: () => Date.now(),
  log: (msg, detail) => console.warn(msg, detail ?? {}),
};

// ─── Crypto helpers ─────────────────────────────────────────────────────────

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

async function hmac(secret: string, label: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${label}\n${data}`)));
}

/** Constant-time comparison of two equal-purpose strings. */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** Keyed hash of a Checkout Session id (or Etsy code): 32 hex chars, not reversible without the secret. */
export async function grantHash(secret: string, kind: 'stripe' | 'etsy', id: string): Promise<string> {
  return hex(await hmac(secret, `grant:${kind}`, id)).slice(0, 32);
}

export async function signToken(secret: string, grant: string, fileKey: string, expires: number): Promise<string> {
  const payload = `${grant}|${fileKey}|${expires}`;
  const sig = await hmac(secret, 'dl-token', payload);
  return `${b64url(enc.encode(payload))}.${b64url(sig)}`;
}

export type TokenCheck =
  | { ok: true; grant: string; fileKey: string; expires: number }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' };

export async function verifyToken(secret: string, token: string, nowSeconds: number): Promise<TokenCheck> {
  const [p, s, extra] = token.split('.');
  if (!p || !s || extra !== undefined || token.length > 600) return { ok: false, reason: 'malformed' };
  const payloadBytes = fromB64url(p);
  if (!payloadBytes) return { ok: false, reason: 'malformed' };
  const payload = new TextDecoder().decode(payloadBytes);
  const parts = payload.split('|');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [grant, fileKey, exp] = parts;
  const expires = Number(exp);
  if (!/^[0-9a-f]{32}$/.test(grant) || !fileKey || !Number.isInteger(expires)) return { ok: false, reason: 'malformed' };
  const expected = b64url(await hmac(secret, 'dl-token', payload));
  if (!safeEqual(expected, s)) return { ok: false, reason: 'bad_signature' };
  if (expires <= nowSeconds) return { ok: false, reason: 'expired' };
  return { ok: true, grant, fileKey, expires };
}

// ─── Stripe session check ───────────────────────────────────────────────────

export const SESSION_ID_RE = /^cs_test_[A-Za-z0-9]{10,200}$/;

/** This build only runs in Stripe test mode: live keys need a code change and Khaneil's approval. */
export function testKeyOnly(key: string | undefined): boolean {
  return typeof key === 'string' && key.startsWith('rk_test_');
}

export function parsePrices(value: unknown): Record<string, string> {
  let map: unknown = value;
  if (typeof value === 'string') {
    try {
      map = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!map || typeof map !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [price, product] of Object.entries(map as Record<string, unknown>)) {
    if (typeof product === 'string' && Object.hasOwn(PRODUCTS, product) && /^price_[A-Za-z0-9]+$/.test(price)) out[price] = product;
  }
  return out;
}

interface StripeSession {
  id?: string;
  livemode?: boolean;
  status?: string;
  payment_status?: string;
  created?: number;
  line_items?: { data?: Array<{ price?: { id?: string } | null }> };
  payment_intent?: null | string | {
    status?: string;
    latest_charge?: null | string | { refunded?: boolean; amount_refunded?: number; disputed?: boolean };
  };
}

export type SessionCheck =
  | { ok: true; product: string }
  | { ok: false; reason: 'not_found' | 'live_mode' | 'unpaid' | 'too_old' | 'refunded' | 'price_not_allowed' | 'stripe_error' };

/** Decide whether a Checkout Session unlocks downloads, and for which product. */
export function judgeSession(s: StripeSession, prices: Record<string, string>, nowSeconds: number): SessionCheck {
  if (s.livemode !== false) return { ok: false, reason: 'live_mode' };
  if (s.status !== 'complete' || s.payment_status !== 'paid') return { ok: false, reason: 'unpaid' };
  if (typeof s.created !== 'number' || nowSeconds - s.created > SESSION_MAX_AGE_SECONDS) return { ok: false, reason: 'too_old' };
  const pi = s.payment_intent;
  if (!pi || typeof pi === 'string' || pi.status !== 'succeeded') return { ok: false, reason: 'unpaid' };
  const charge = pi.latest_charge;
  if (!charge || typeof charge === 'string') return { ok: false, reason: 'unpaid' };
  if (charge.refunded || (charge.amount_refunded ?? 0) > 0 || charge.disputed) return { ok: false, reason: 'refunded' };
  const items = s.line_items?.data ?? [];
  const products = new Set<string>();
  for (const item of items) {
    const id = item.price?.id;
    if (!id || !Object.hasOwn(prices, id)) return { ok: false, reason: 'price_not_allowed' };
    products.add(prices[id]);
  }
  if (products.size !== 1) return { ok: false, reason: 'price_not_allowed' };
  return { ok: true, product: [...products][0] };
}

export async function fetchSession(sessionId: string, key: string, deps: Deps): Promise<StripeSession | 'not_found' | 'error'> {
  const url = new URL(`https://api.stripe.com/v1/checkout/sessions/${sessionId}`);
  url.searchParams.append('expand[]', 'line_items');
  url.searchParams.append('expand[]', 'payment_intent.latest_charge');
  try {
    const res = await deps.fetch(url.toString(), {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return 'not_found';
    if (!res.ok) return 'error';
    return (await res.json()) as StripeSession;
  } catch {
    return 'error';
  }
}

// ─── Storage ────────────────────────────────────────────────────────────────

async function recordGrant(db: D1Like, grant: string, product: string, source: 'stripe' | 'etsy', nowSeconds: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO delivery_grants (grant_hash, product, source, first_seen, page_views)
       VALUES (?1, ?2, ?3, ?4, 1)
       ON CONFLICT (grant_hash) DO UPDATE SET page_views = page_views + 1`,
    )
    .bind(grant, product, source, nowSeconds)
    .run();
}

async function lookupGrant(db: D1Like, grant: string) {
  return db.prepare('SELECT product, source FROM delivery_grants WHERE grant_hash = ?1').bind(grant).first<{ product: string; source: string }>();
}

/** Count one download; null once the cap is reached. Atomic in one statement. */
export async function countDownload(db: D1Like, grant: string, fileKey: string, cap: number, nowSeconds: number): Promise<number | null> {
  const row = await db
    .prepare(
      `INSERT INTO delivery_downloads (grant_hash, file_key, count, last_at)
       VALUES (?1, ?2, 1, ?3)
       ON CONFLICT (grant_hash, file_key) DO UPDATE SET count = count + 1, last_at = ?3 WHERE count < ?4
       RETURNING count`,
    )
    .bind(grant, fileKey, nowSeconds, cap)
    .first<{ count: number }>();
  return row ? row.count : null;
}

// ─── Pages ──────────────────────────────────────────────────────────────────

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'private, no-store',
  // The session id is in the /thanks URL and the token in /dl: never send either onward.
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * "Night drive" look (Khaneil's pick, 2026-12-11): a dark page with a neon
 * street poster on top, matching the loops. Self-contained (inline CSS, no
 * images or fonts) so the strict CSP above holds. The poster is drawn in CSS
 * until a still from the real render exists.
 */
const NIGHT_DRIVE_CSS = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:radial-gradient(120% 70% at 75% 0%,#3b1640 0%,#121315 58%) #121315;color:#f3f3f1;font:16px/1.55 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:40rem;margin:0 auto;padding:clamp(20px,5vw,48px) 20px 48px}
.poster{position:relative;height:clamp(120px,28vw,190px);border-radius:14px;overflow:hidden;margin-bottom:22px;background:linear-gradient(90deg,#2a1240,#c2206b 55%,#1d6fd1)}
.poster::before{content:"";position:absolute;inset:0;background:repeating-linear-gradient(100deg,rgba(255,255,255,.09) 0 1px,transparent 1px 9px)}
.poster::after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(18,19,21,0) 35%,#121315)}
.mark{position:absolute;left:16px;bottom:12px;z-index:1;width:34px;height:34px;border-radius:9px;display:grid;place-items:center;font-weight:800;color:#121315;background:linear-gradient(135deg,#f3f3f1,#8e939a)}
.eyebrow{margin:0 0 4px;color:#ff8cc3;font-size:13px;font-weight:600;letter-spacing:.02em}
h1{margin:0 0 6px;font-size:clamp(24px,5vw,32px);line-height:1.1;text-wrap:balance}
p{margin:0 0 14px;color:#c9ccd2}
ul{list-style:none;margin:8px 0 0;padding:0}
li{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 2px;border-bottom:1px solid rgba(255,255,255,.14)}
li span{min-width:0;overflow-wrap:anywhere}
a{color:#ffb3d6}
a.btn{flex:none;display:inline-flex;align-items:center;min-height:44px;padding:0 16px;border:1px solid #e85aa0;border-radius:10px;color:#ffe3f0;text-decoration:none;font-weight:600}
a.btn:hover{background:rgba(232,90,160,.16)}
a:focus-visible{outline:2px solid #ffb3d6;outline-offset:3px}
.note{margin-top:16px;color:#a7abb2;font-size:14px}
`;

export function page(title: string, bodyHtml: string, status = 200, eyebrow = 'Benjaire loops'): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="theme-color" content="#121315"><title>${esc(title)} · Benjaire</title>
<style>${NIGHT_DRIVE_CSS}</style></head>
<body><main><div class="poster" aria-hidden="true"><span class="mark">B</span></div><p class="eyebrow">${esc(eyebrow)}</p><h1>${esc(title)}</h1>${bodyHtml}</main></body></html>`;
  return new Response(html, { status, headers: PAGE_HEADERS });
}

const HELP = '<p class="note">Need help? <a href="/contact">Contact Benjaire</a> and mention your order date. We never ask for your card details.</p>';

const REFUSALS: Record<string, { status: number; title: string; text: string }> = {
  not_set_up: { status: 503, title: 'Downloads are being set up', text: 'Your purchase is safe. Please try this page again later.' },
  paused: { status: 503, title: 'Downloads are paused for a moment', text: 'Your purchase is safe. Please try this page again in a little while.' },
  rate_limited: { status: 429, title: 'Too many tries', text: 'Please wait a minute and try again.' },
  bad_request: { status: 400, title: 'This link is not complete', text: 'Open the page Stripe showed after checkout, or use the link from your receipt.' },
  not_found: { status: 404, title: 'We could not find this order', text: 'Check that you used the full link from checkout.' },
  live_mode: { status: 403, title: 'This order cannot be delivered here', text: 'Please contact us so we can help.' },
  unpaid: { status: 402, title: 'Payment not finished', text: 'This order has not been paid. If you were charged, contact us.' },
  too_old: { status: 410, title: 'This download page has expired', text: 'Download pages stay open for 30 days after purchase. Contact us and we will help.' },
  refunded: { status: 410, title: 'This order was refunded', text: 'Downloads close when an order is refunded.' },
  price_not_allowed: { status: 403, title: 'This order has no downloads', text: 'Please contact us so we can help.' },
  stripe_error: { status: 503, title: 'We could not check your order right now', text: 'Please refresh this page in a minute.' },
  bad_code: { status: 404, title: 'This access code does not work', text: 'Check the code in your Etsy download. Codes change from time to time; contact us if yours stopped working.' },
  malformed: { status: 404, title: 'This download link does not work', text: 'Go back to your download page to get a fresh link.' },
  bad_signature: { status: 404, title: 'This download link does not work', text: 'Go back to your download page to get a fresh link.' },
  expired: { status: 410, title: 'This download link has expired', text: 'Links last 24 hours. Open your download page again for fresh links (within 30 days of purchase).' },
  not_unlocked: { status: 403, title: 'This file is not part of your order', text: 'Go back to your download page for your files.' },
  cap_reached: { status: 429, title: 'Download limit reached', text: `Each file can be downloaded ${DOWNLOAD_CAP} times. Contact us if you need it again.` },
  missing_file: { status: 404, title: 'This file is not available yet', text: 'Please contact us so we can send it.' },
};

export function refuse(reason: string, deps: Deps, where: string): Response {
  // Reason codes only: never the session id, token, code or anything about the buyer.
  deps.log('delivery refused', { where, reason });
  const r = REFUSALS[reason] ?? REFUSALS.bad_request;
  return page(r.title, `<p>${esc(r.text)}</p>${HELP}`, r.status);
}

function ready(env: DeliveryEnv): env is DeliveryEnv & { DELIVERY_DB: D1Like; DELIVERY_BUCKET: R2Like; DELIVERY_SECRET: string } {
  return !!env.DELIVERY_DB && !!env.DELIVERY_BUCKET && typeof env.DELIVERY_SECRET === 'string' && env.DELIVERY_SECRET.length >= 32;
}

function paused(value: unknown): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

async function underLimits(env: DeliveryEnv, req: Request, scope: string): Promise<boolean> {
  const ip = req.headers.get('CF-Connecting-IP') ?? 'unknown';
  if (env.CONTACT_LIMITER && !(await env.CONTACT_LIMITER.limit({ key: `${scope}:${ip}` })).success) return false;
  if (env.SITE_LIMITER && !(await env.SITE_LIMITER.limit({ key: SITE_CAP_KEY })).success) return false;
  return true;
}

async function linksPage(env: DeliveryEnv & { DELIVERY_SECRET: string }, product: string, grant: string, nowSeconds: number, intro: string, perBuyerCap = true): Promise<Response> {
  const p = PRODUCTS[product];
  const expires = nowSeconds + TOKEN_TTL_SECONDS;
  const items: string[] = [];
  for (const f of p.files) {
    const token = await signToken(env.DELIVERY_SECRET, grant, f.key, expires);
    items.push(`<li><span>${esc(f.label)}</span><a class="btn" href="/dl/${token}" rel="noreferrer" download aria-label="Download ${esc(f.label)}">Download</a></li>`);
  }
  return page(
    'Your loops are ready',
    `<p>${esc(intro)}</p><ul>${items.join('')}</ul><p class="note">Links last 24 hours. Come back to this page for fresh links.${perBuyerCap ? ` Each file can be downloaded ${DOWNLOAD_CAP} times.` : ''}</p>${HELP}`,
    200,
    p.name,
  );
}

// ─── Handlers ───────────────────────────────────────────────────────────────

/** GET /thanks/<product>?session_id=cs_test_... */
export async function handleThanks(req: Request, env: DeliveryEnv, deps: Deps = defaultDeps): Promise<Response> {
  const url = new URL(req.url);
  const slug = url.pathname.split('/')[2] ?? '';
  if (req.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  if (!ready(env) || !testKeyOnly(env.STRIPE_DELIVERY_KEY)) return refuse('not_set_up', deps, 'thanks');
  if (paused(env.DELIVERY_PAUSED)) return refuse('paused', deps, 'thanks');
  const sessionId = url.searchParams.get('session_id') ?? '';
  if (!Object.hasOwn(PRODUCTS, slug) || !SESSION_ID_RE.test(sessionId)) return refuse('bad_request', deps, 'thanks');
  if (!(await underLimits(env, req, 'thanks'))) return refuse('rate_limited', deps, 'thanks');

  const session = await fetchSession(sessionId, env.STRIPE_DELIVERY_KEY!, deps);
  if (session === 'not_found') return refuse('not_found', deps, 'thanks');
  if (session === 'error') return refuse('stripe_error', deps, 'thanks');
  const nowSeconds = Math.floor(deps.now() / 1000);
  const verdict = judgeSession(session, parsePrices(env.DELIVERY_PRICES), nowSeconds);
  if (!verdict.ok) return refuse(verdict.reason, deps, 'thanks');
  // The path names the product the Payment Link was set up for; the paid price decides.
  if (verdict.product !== slug) {
    const to = new URL(`/thanks/${verdict.product}`, url);
    to.searchParams.set('session_id', sessionId);
    return new Response(null, { status: 303, headers: { Location: to.toString(), 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' } });
  }
  const grant = await grantHash(env.DELIVERY_SECRET, 'stripe', sessionId);
  await recordGrant(env.DELIVERY_DB, grant, verdict.product, 'stripe', nowSeconds);
  return linksPage(env, verdict.product, grant, nowSeconds, 'Thank you for your order. Your files are ready.');
}

/** Accepted Etsy codes for a product, from the ETSY_CODES secret. */
export function etsyCodes(json: string | undefined, product: string): string[] {
  if (!json) return [];
  try {
    const map = JSON.parse(json) as Record<string, unknown>;
    const list = Object.hasOwn(map, product) ? map[product] : undefined;
    return Array.isArray(list) ? list.filter((c): c is string => typeof c === 'string' && c.length >= 8) : [];
  } catch {
    return [];
  }
}

/** GET /etsy/<product>/<code> */
export async function handleEtsy(req: Request, env: DeliveryEnv, deps: Deps = defaultDeps): Promise<Response> {
  const [, , slug = '', code = '', extra] = new URL(req.url).pathname.split('/');
  if (req.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  if (!ready(env)) return refuse('not_set_up', deps, 'etsy');
  if (paused(env.DELIVERY_PAUSED)) return refuse('paused', deps, 'etsy');
  // Count every attempt, right or wrong, so codes can't be guessed.
  if (!(await underLimits(env, req, 'etsy'))) return refuse('rate_limited', deps, 'etsy');
  if (extra !== undefined || !Object.hasOwn(PRODUCTS, slug) || !/^[A-Za-z0-9-]{8,64}$/.test(code)) return refuse('bad_code', deps, 'etsy');
  const accepted = etsyCodes(env.ETSY_CODES, slug);
  let match = false;
  for (const c of accepted) match = safeEqual(c, code) || match;
  if (!match) return refuse('bad_code', deps, 'etsy');
  const nowSeconds = Math.floor(deps.now() / 1000);
  const grant = await grantHash(env.DELIVERY_SECRET, 'etsy', `${slug}:${code}`);
  await recordGrant(env.DELIVERY_DB, grant, slug, 'etsy', nowSeconds);
  return linksPage(env, slug, grant, nowSeconds, 'Thank you for your Etsy order. Your files are ready.', false);
}

/** GET /dl/<token> */
export async function handleDownload(req: Request, env: DeliveryEnv, deps: Deps = defaultDeps): Promise<Response> {
  if (req.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  if (!ready(env)) return refuse('not_set_up', deps, 'dl');
  if (paused(env.DELIVERY_PAUSED)) return refuse('paused', deps, 'dl');
  const token = new URL(req.url).pathname.slice('/dl/'.length);
  const nowSeconds = Math.floor(deps.now() / 1000);
  const check = await verifyToken(env.DELIVERY_SECRET, token, nowSeconds);
  if (!check.ok) return refuse(check.reason, deps, 'dl');
  if (!(await underLimits(env, req, 'dl'))) return refuse('rate_limited', deps, 'dl');

  const grant = await lookupGrant(env.DELIVERY_DB, check.grant);
  const product = grant && Object.hasOwn(PRODUCTS, grant.product) ? PRODUCTS[grant.product] : undefined;
  if (!product || !product.files.some((f) => f.key === check.fileKey)) return refuse('not_unlocked', deps, 'dl');

  const object = await env.DELIVERY_BUCKET.get(check.fileKey);
  if (!object) return refuse('missing_file', deps, 'dl');
  const etsyCap = Number(env.ETSY_DOWNLOAD_CAP) > 0 ? Math.floor(Number(env.ETSY_DOWNLOAD_CAP)) : ETSY_DOWNLOAD_CAP_DEFAULT;
  const cap = grant!.source === 'etsy' ? etsyCap : DOWNLOAD_CAP;
  const count = await countDownload(env.DELIVERY_DB, check.grant, check.fileKey, cap, nowSeconds);
  if (count === null) {
    await object.body.cancel();
    return refuse('cap_reached', deps, 'dl');
  }
  const filename = check.fileKey.split('/').pop()!.replace(/[^A-Za-z0-9._-]/g, '_');
  return new Response(object.body, {
    headers: {
      'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream',
      'Content-Length': String(object.size),
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export function deliveryRoute(pathname: string): 'thanks' | 'dl' | 'etsy' | undefined {
  if (pathname.startsWith('/thanks/')) return 'thanks';
  if (pathname.startsWith('/dl/')) return 'dl';
  if (pathname.startsWith('/etsy/')) return 'etsy';
  return undefined;
}
