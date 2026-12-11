// Loop delivery tests, all in Stripe test mode with placeholder files.
// D1 is a real SQLite database (node:sqlite) running the migration in
// migrations/, R2 is an in-memory map, and Stripe is a fake fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DOWNLOAD_CAP, PRODUCTS, SESSION_MAX_AGE_SECONDS, TOKEN_TTL_SECONDS,
  grantHash, handleDownload, handleEtsy, handleThanks, judgeSession, signToken, verifyToken,
  type D1Like, type DeliveryEnv, type Deps, type R2Like,
} from './delivery.ts';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const KEY = 'rk_test_fake';
const PRICES = { price_c01test: 'c01', price_personaltest: 'personal', price_singletest: 'single' };
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const nowS = Math.floor(NOW / 1000);
const EMAIL = 'buyer@example.com';

function d1(): D1Like & { raw: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_loop_delivery.sql', import.meta.url), 'utf8'));
  return {
    raw: db,
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      return {
        bind(...values: unknown[]) {
          const args = values as (string | number)[];
          return {
            async first<T>() { return (stmt.get(...args) as T | undefined) ?? null; },
            async run() { return stmt.run(...args); },
          };
        },
      };
    },
  };
}

function bucket(): R2Like {
  const files = new Map<string, string>();
  for (const p of Object.values(PRODUCTS)) for (const f of p.files) files.set(f.key, `placeholder ${f.key}`);
  return {
    async get(key) {
      const text = files.get(key);
      if (text === undefined) return null;
      return { body: new Response(text).body!, size: text.length, httpMetadata: { contentType: 'video/mp4' } };
    },
  };
}

interface FakeSession {
  id: string; livemode: boolean; status: string; payment_status: string; created: number;
  customer_details: { email: string; name: string };
  line_items: { data: { price: { id: string } }[] };
  payment_intent: { status: string; latest_charge: { refunded: boolean; amount_refunded: number; disputed: boolean } };
}
function session(id: string, price: string, over: Partial<FakeSession> = {}): FakeSession {
  return {
    id, livemode: false, status: 'complete', payment_status: 'paid', created: nowS - 60,
    customer_details: { email: EMAIL, name: 'Test Buyer' },
    line_items: { data: [{ price: { id: price } }] },
    payment_intent: { status: 'succeeded', latest_charge: { refunded: false, amount_refunded: 0, disputed: false } },
    ...over,
  };
}

function setup(sessions: FakeSession[] = [], extra: Partial<DeliveryEnv> = {}) {
  const logs: string[] = [];
  let now = NOW;
  const stripeCalls: string[] = [];
  const deps: Deps = {
    now: () => now,
    log: (msg, detail) => logs.push(`${msg} ${JSON.stringify(detail ?? {})}`),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      stripeCalls.push(url);
      assert.equal((init?.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
      const id = new URL(url).pathname.split('/').pop();
      const s = sessions.find((x) => x.id === id);
      return s ? Response.json(s) : Response.json({ error: { message: 'No such checkout.session' } }, { status: 404 });
    }) as typeof fetch,
  };
  const db = d1();
  const env: DeliveryEnv = {
    DELIVERY_DB: db, DELIVERY_BUCKET: bucket(), DELIVERY_SECRET: SECRET, STRIPE_DELIVERY_KEY: KEY,
    DELIVERY_PRICES: JSON.stringify(PRICES), ETSY_CODES: JSON.stringify({ c01: ['ETSY-C01-ROUND2'] }), ...extra,
  };
  return { env, deps, db, logs, stripeCalls, advance: (ms: number) => { now += ms; } };
}

const req = (path: string) => new Request(`https://benjaire.com${path}`);
const links = async (res: Response) => [...(await res.text()).matchAll(/href="(\/dl\/[^"]+)"/g)].map((m) => m[1]);
const fileOf = async (token: string) => {
  const v = await verifyToken(SECRET, token.replace('/dl/', ''), nowS);
  assert.ok(v.ok);
  return v.fileKey;
};

test('each product unlocks only its own files', async () => {
  const ids = { c01: 'cs_test_c01AAAAAAAAAA', personal: 'cs_test_persAAAAAAAAA', single: 'cs_test_singAAAAAAAAA' };
  const t = setup([
    session(ids.c01, 'price_c01test'), session(ids.personal, 'price_personaltest'), session(ids.single, 'price_singletest'),
  ]);
  const tokens: Record<string, string[]> = {};
  for (const [slug, id] of Object.entries(ids)) {
    const res = await handleThanks(req(`/thanks/${slug}?session_id=${id}`), t.env, t.deps);
    assert.equal(res.status, 200);
    tokens[slug] = await links(res);
    const keys = await Promise.all(tokens[slug].map(fileOf));
    assert.deepEqual(keys, PRODUCTS[slug].files.map((f) => f.key));
    for (const k of keys) assert.ok(k.startsWith(`${slug}/`));
  }
  // A Collection 01 link works; the same file signed for a Single loop purchase does not.
  const ok = await handleDownload(req(tokens.c01[0]), t.env, t.deps);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('Content-Disposition')!, /attachment/);
  assert.equal(await ok.text(), `placeholder ${PRODUCTS.c01.files[0].key}`);
  const singleGrant = await grantHash(SECRET, 'stripe', ids.single);
  const crossed = await signToken(SECRET, singleGrant, PRODUCTS.c01.files[0].key, nowS + 100);
  assert.equal((await handleDownload(req(`/dl/${crossed}`), t.env, t.deps)).status, 403);
});

test('the wrong product in the path redirects to the paid product', async () => {
  const t = setup([session('cs_test_wrongpathAAAA', 'price_singletest')]);
  const res = await handleThanks(req('/thanks/c01?session_id=cs_test_wrongpathAAAA'), t.env, t.deps);
  assert.equal(res.status, 303);
  assert.match(res.headers.get('Location')!, /\/thanks\/single\?session_id=cs_test_wrongpathAAAA$/);
});

test('an expired link fails and the page reissues fresh links within 30 days', async () => {
  const id = 'cs_test_expiryAAAAAAA';
  const t = setup([session(id, 'price_c01test')]);
  const [first] = await links(await handleThanks(req(`/thanks/c01?session_id=${id}`), t.env, t.deps));
  t.advance((TOKEN_TTL_SECONDS + 1) * 1000);
  assert.equal((await handleDownload(req(first), t.env, t.deps)).status, 410);
  const res = await handleThanks(req(`/thanks/c01?session_id=${id}`), t.env, t.deps);
  assert.equal(res.status, 200);
  const [fresh] = await links(res);
  assert.notEqual(fresh, first);
  assert.equal((await handleDownload(req(fresh), t.env, t.deps)).status, 200);
});

test('the page closes after 30 days', async () => {
  const id = 'cs_test_oldAAAAAAAAAA';
  const t = setup([session(id, 'price_c01test', { created: nowS - SESSION_MAX_AGE_SECONDS - 1 })]);
  assert.equal((await handleThanks(req(`/thanks/c01?session_id=${id}`), t.env, t.deps)).status, 410);
});

test('the 21st download of a file fails', async () => {
  const id = 'cs_test_capAAAAAAAAAA';
  const t = setup([session(id, 'price_singletest')]);
  const [link] = await links(await handleThanks(req(`/thanks/single?session_id=${id}`), t.env, t.deps));
  for (let i = 1; i <= DOWNLOAD_CAP; i++) {
    const res = await handleDownload(req(link), t.env, t.deps);
    assert.equal(res.status, 200, `download ${i}`);
    await res.arrayBuffer();
  }
  assert.equal((await handleDownload(req(link), t.env, t.deps)).status, 429);
});

test('refunded, disputed, unpaid, live or unlisted sessions fail', async () => {
  const charge = (over: object) => ({ payment_intent: { status: 'succeeded', latest_charge: { refunded: false, amount_refunded: 0, disputed: false, ...over } } });
  const t = setup([
    session('cs_test_refundAAAAAAA', 'price_c01test', charge({ refunded: true, amount_refunded: 2400 })),
    session('cs_test_partialAAAAAA', 'price_c01test', charge({ amount_refunded: 100 })),
    session('cs_test_disputeAAAAAA', 'price_c01test', charge({ disputed: true })),
    session('cs_test_unpaidAAAAAAA', 'price_c01test', { payment_status: 'unpaid' }),
    session('cs_test_liveAAAAAAAAA', 'price_c01test', { livemode: true }),
    session('cs_test_otherpriceAAA', 'price_somethingelse'),
  ]);
  const expect: Record<string, number> = {
    cs_test_refundAAAAAAA: 410, cs_test_partialAAAAAA: 410, cs_test_disputeAAAAAA: 410,
    cs_test_unpaidAAAAAAA: 402, cs_test_liveAAAAAAAAA: 403, cs_test_otherpriceAAA: 403, cs_test_missingAAAAAA: 404,
  };
  for (const [id, status] of Object.entries(expect)) {
    const res = await handleThanks(req(`/thanks/c01?session_id=${id}`), t.env, t.deps);
    assert.equal(res.status, status, id);
    assert.deepEqual(await links(res), [], id);
  }
  // Refused sessions leave nothing behind.
  assert.equal((t.db.raw.prepare('SELECT count(*) AS n FROM delivery_grants').get() as { n: number }).n, 0);
});

test('live session ids and live keys are refused before Stripe is called', async () => {
  const t = setup([], { STRIPE_DELIVERY_KEY: 'rk_live_nope' });
  assert.equal((await handleThanks(req('/thanks/c01?session_id=cs_test_aaaaaaaaaaaa'), t.env, t.deps)).status, 503);
  const t2 = setup();
  assert.equal((await handleThanks(req('/thanks/c01?session_id=cs_live_aaaaaaaaaaaa'), t2.env, t2.deps)).status, 400);
  assert.equal(t.stripeCalls.length + t2.stripeCalls.length, 0);
});

test('Etsy: a valid code unlocks its product; unknown, rotated or other-product codes fail', async () => {
  const t = setup();
  const res = await handleEtsy(req('/etsy/c01/ETSY-C01-ROUND2'), t.env, t.deps);
  assert.equal(res.status, 200);
  const etsyLinks = await links(res);
  assert.equal(etsyLinks.length, PRODUCTS.c01.files.length);
  assert.equal((await handleDownload(req(etsyLinks[0]), t.env, t.deps)).status, 200);
  assert.equal((await handleEtsy(req('/etsy/c01/ETSY-WRONG-CODE'), t.env, t.deps)).status, 404);
  assert.equal((await handleEtsy(req('/etsy/single/ETSY-C01-ROUND2'), t.env, t.deps)).status, 404);
  // Rotate: replace the secret. The old code stops working, and so do links minted under it once they expire.
  t.env.ETSY_CODES = JSON.stringify({ c01: ['ETSY-C01-ROUND3'] });
  assert.equal((await handleEtsy(req('/etsy/c01/ETSY-C01-ROUND2'), t.env, t.deps)).status, 404);
  assert.equal((await handleEtsy(req('/etsy/c01/ETSY-C01-ROUND3'), t.env, t.deps)).status, 200);
});

test('Etsy codes are rate limited, wrong guesses included', async () => {
  let calls = 0;
  const t = setup([], { CONTACT_LIMITER: { limit: async ({ key }) => { assert.match(key, /^etsy:/); calls++; return { success: calls <= 5 }; } } });
  for (let i = 0; i < 5; i++) assert.equal((await handleEtsy(req(`/etsy/c01/GUESS-000${i}`), t.env, t.deps)).status, 404);
  assert.equal((await handleEtsy(req('/etsy/c01/ETSY-C01-ROUND2'), t.env, t.deps)).status, 429);
});

test('tampered or foreign tokens fail', async () => {
  const t = setup();
  const grant = await grantHash(SECRET, 'stripe', 'cs_test_whateverAAAA');
  const good = await signToken(SECRET, grant, 'c01/license.txt', nowS + 100);
  const [p, s] = good.split('.');
  const otherPayload = Buffer.from(`${grant}|personal/license.txt|${nowS + 100}`).toString('base64url');
  assert.equal((await verifyToken(SECRET, `${otherPayload}.${s}`, nowS)).ok, false);
  assert.equal((await verifyToken('another-secret-0123456789abcdef0123', good, nowS)).ok, false);
  assert.equal((await verifyToken(SECRET, `${p}.${s}x`, nowS)).ok, false);
  assert.equal((await handleDownload(req(`/dl/${p}.${s}`), t.env, t.deps)).status, 403); // valid signature, no grant
});

test('without bindings or secrets every route says "being set up"', async () => {
  const t = setup();
  const env = { ...t.env, DELIVERY_DB: undefined };
  for (const path of ['/thanks/c01?session_id=cs_test_aaaaaaaaaaaa', '/dl/x.y', '/etsy/c01/ETSY-C01-ROUND2']) {
    const handler = path.startsWith('/thanks') ? handleThanks : path.startsWith('/dl') ? handleDownload : handleEtsy;
    assert.equal((await handler(req(path), env, t.deps)).status, 503, path);
  }
  const paused = { ...t.env, DELIVERY_PAUSED: '1' };
  assert.equal((await handleEtsy(req('/etsy/c01/ETSY-C01-ROUND2'), paused, t.deps)).status, 503);
});

test('no session ids, codes, tokens or emails reach the logs or the database', async () => {
  const id = 'cs_test_privacyAAAAAA';
  const t = setup([session(id, 'price_c01test'), session('cs_test_refundBBBBBBB', 'price_c01test', { payment_intent: { status: 'succeeded', latest_charge: { refunded: true, amount_refunded: 2400, disputed: false } } })]);
  const res = await handleThanks(req(`/thanks/c01?session_id=${id}`), t.env, t.deps);
  const page = await res.text();
  assert.ok(!page.includes(EMAIL) && !page.includes('Test Buyer'));
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  await handleThanks(req('/thanks/c01?session_id=cs_test_refundBBBBBBB'), t.env, t.deps);
  await handleEtsy(req('/etsy/c01/ETSY-BAD-CODE1'), t.env, t.deps);
  await handleDownload(req('/dl/garbage.token'), t.env, t.deps);
  const logs = t.logs.join('\n');
  assert.ok(t.logs.length >= 3);
  for (const secret of [id, 'cs_test_', EMAIL, 'ETSY-', KEY, SECRET, 'garbage']) assert.ok(!logs.includes(secret), secret);
  const rows = JSON.stringify([
    ...t.db.raw.prepare('SELECT * FROM delivery_grants').all(),
    ...t.db.raw.prepare('SELECT * FROM delivery_downloads').all(),
  ]);
  for (const secret of [id, EMAIL, 'Test Buyer', 'ETSY-']) assert.ok(!rows.includes(secret), secret);
});

test('judgeSession refuses a mixed cart', () => {
  const s = session('cs_test_mixedAAAAAAA', 'price_c01test');
  s.line_items.data.push({ price: { id: 'price_singletest' } });
  assert.deepEqual(judgeSession(s, PRICES, nowS), { ok: false, reason: 'price_not_allowed' });
});

test('no Stripe keys or webhook secrets are committed', () => {
  const root = new URL('../..', import.meta.url).pathname;
  const skip = new Set(['node_modules', 'dist', '.git', '.astro']);
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (skip.has(name)) continue;
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (st.size < 2_000_000 && /\.(ts|js|mjs|json|jsonc|md|astro|sql|yml|yaml|html|toml|txt)$/.test(name)) {
        const text = readFileSync(path, 'utf8');
        if (/\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}/.test(text) || /\bwhsec_[A-Za-z0-9]{16,}/.test(text)) bad.push(path);
      }
    }
  };
  walk(root);
  assert.deepEqual(bad, []);
});
