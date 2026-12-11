// Secrets and optional settings configured in the Cloudflare dashboard.
// They are not in wrangler.jsonc because this repository is public.
interface Env {
  TURNSTILE_SECRET_KEY: string;
  /** Verified Email Routing destination that receives inquiries. */
  CONTACT_TO: string;
  /** Optional JSON map of category → verified destination address. */
  CATEGORY_RECIPIENTS?: string;
  /** Optional Benjaire Flow intake webhook (n8n). Both must be set to forward inquiries. */
  FLOW_INTAKE_URL?: string;
  /** Shared secret sent as the x-flow-key header. */
  FLOW_INTAKE_KEY?: string;
  /** Stripe secret key for Checkout Sessions (sk_live_ in production, sk_test_ in previews). */
  STRIPE_SECRET_KEY?: string;
  /** Kill switch: "1" stops contact emails and the Flow forward. Unset keeps them on. */
  CONTACT_PAUSED?: string;
  /** Kill switch: "1" stops Stripe API calls; buyers go to the Payment Link. Unset keeps them on. */
  CHECKOUT_PAUSED?: string;
  /** Optional AI Ops Atlas run feed, e.g. https://ai-ops-atlas.pages.dev/api/hooks/agents. */
  ATLAS_FEED_URL?: string;
  /** Atlas's write-only AGENT_FEED_TOKEN. Both must be set to report runs. */
  ATLAS_FEED_TOKEN?: string;

  // Loop download delivery (worker/delivery.ts). Everything below is optional:
  // until the D1 database, R2 bucket and secrets exist, /thanks, /dl and /etsy
  // answer "Downloads are being set up" (HTTP 503).
  /** Proposed D1 binding (database benjaire-delivery). */
  DELIVERY_DB?: D1Database;
  /** Proposed R2 binding (private bucket benjaire-loops, no public access). */
  DELIVERY_BUCKET?: R2Bucket;
  /** 32+ random characters. Signs download links and keys the stored hashes. */
  DELIVERY_SECRET?: string;
  /** Restricted read-only Stripe key (rk_test_ only in this build). */
  STRIPE_DELIVERY_KEY?: string;
  /** JSON map of allowlisted price id to product slug (c01, personal, single). */
  DELIVERY_PRICES?: string;
  /** JSON map of product slug to accepted Etsy access codes. Replace to rotate. */
  ETSY_CODES?: string;
  /** Optional per-code, per-file download cap for Etsy codes (default 200). */
  ETSY_DOWNLOAD_CAP?: string;
  /** Kill switch: "1" closes /thanks, /dl and /etsy. */
  DELIVERY_PAUSED?: string;
}
