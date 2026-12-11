# Loop download delivery (PASSION-001)

Buyers of the Benjaire loops get their files within a minute through private links that
expire. Nothing about the buyer is stored. **This build runs in Stripe test mode only**: the
Worker refuses any key that is not `rk_test_` and any session that is not `cs_test_`. Going
live is a separate, approved change.

## How it works

| Route | What it does |
|---|---|
| `/thanks/<product>?session_id=cs_test_...` | Stripe Payment Link redirect. Reads the Checkout Session with a restricted read-only key. Accepts only a paid, complete, unrefunded, undisputed session under 30 days old whose price is in `DELIVERY_PRICES`, then lists one `/dl/` link per file. Opening it again (within 30 days) gives fresh links. |
| `/dl/<token>` | Checks an HMAC over (session hash, file key, 24 hour expiry), checks the file belongs to the purchased product, counts the download (20 per file per purchase) and streams the file from the private R2 bucket through the Worker binding. |
| `/etsy/<product>/<code>` | Etsy buyers. Accepts a code from the `ETSY_CODES` secret, rate limited per visitor and site-wide, and lists the same kind of links (cap 200 per file per code, `ETSY_DOWNLOAD_CAP`). |

Products: `c01` Collection 01 ($24), `personal` Personalized edition ($39), `single` Single loop
($8). Files per product are in `PRODUCTS` (`site/worker/delivery.ts`); placeholders until the
renders exist.

## What is stored

D1 database `benjaire-delivery` (`site/migrations/0001_loop_delivery.sql`):

- `delivery_grants`: keyed hash of the session id or Etsy code (HMAC with `DELIVERY_SECRET`),
  product, source (`stripe` or `etsy`), first seen time, page views.
- `delivery_downloads`: the same hash, file key, count, last download time.

No names, emails, session ids, IP addresses or card details. Nothing goes to Supabase. Logs
carry only a reason code such as `refunded` or `expired`.

## Setup in test mode (each step needs Khaneil's OK)

1. Stripe (test mode): create a **restricted key** with read access to Checkout Sessions,
   PaymentIntents and Charges, nothing else. Save it as the Worker secret
   `STRIPE_DELIVERY_KEY`.
2. Run `node scripts/delivery-test-setup.mjs` with `STRIPE_TEST_SECRET_KEY=sk_test_...` and
   `DELIVERY_BASE_URL=<preview host>`. It creates the three test Payment Links and prints the
   `DELIVERY_PRICES` value.
3. Cloudflare: create the private R2 bucket `benjaire-loops` (no public access, no r2.dev,
   no custom domain) and the D1 database `benjaire-delivery`, add both bindings to
   `wrangler.jsonc` (production and `previews`), and apply the migration.
4. Worker secrets: `DELIVERY_SECRET` (32+ random characters, `openssl rand -base64 48`),
   `STRIPE_DELIVERY_KEY`, `ETSY_CODES` (for example `{"c01":["C01-7Q4M-XK2P"]}`).
5. Upload placeholder files to the keys listed in `PRODUCTS`.
6. Buy each product with test card `4242 4242 4242 4242`, then refund one in the dashboard
   and reopen its page: it must say the order was refunded.

Until step 3 and 4 are done, every route answers "Downloads are being set up" (503).

## Rotate an Etsy code

Replace the `ETSY_CODES` secret with the new code and update the Etsy listing's download
file. The old code stops at once; links it already issued expire within 24 hours.

## Stop it

Set the Worker secret `DELIVERY_PAUSED=1` (same steps as the other kill switches in
`kill-switches.md`). Every route answers "paused" and nothing is served. Rotating
`DELIVERY_SECRET` invalidates every link at once.

## Known limits

- A refund closes the download page at once, but a link minted before the refund works until
  it expires (at most 24 hours). There is no webhook, by design.
- Etsy codes are shared by every buyer of a listing, so their cap is per code, not per buyer.
