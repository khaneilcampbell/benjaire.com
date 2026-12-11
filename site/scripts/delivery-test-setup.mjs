// Creates the three loop products, prices and Payment Links in Stripe TEST
// mode, each redirecting to /thanks/<product>?session_id={CHECKOUT_SESSION_ID},
// and prints the DELIVERY_PRICES value for the Worker. Refuses any live key.
//
//   STRIPE_TEST_SECRET_KEY=sk_test_... DELIVERY_BASE_URL=https://<preview-host> \
//     node scripts/delivery-test-setup.mjs
//
// Run it once. Running it again creates a second set of test products.
const key = process.env.STRIPE_TEST_SECRET_KEY ?? '';
const base = (process.env.DELIVERY_BASE_URL ?? '').replace(/\/+$/, '');
if (!key.startsWith('sk_test_')) {
  console.error('STRIPE_TEST_SECRET_KEY must be a Stripe TEST secret key (sk_test_...). Live keys are refused.');
  process.exit(1);
}
if (!/^https:\/\/[a-z0-9.-]+$/i.test(base)) {
  console.error('DELIVERY_BASE_URL must be an https origin, for example the Worker preview host.');
  process.exit(1);
}

const LOOPS = [
  { slug: 'c01', name: 'Collection 01 (test)', cents: 2400 },
  { slug: 'personal', name: 'Personalized edition (test)', cents: 3900 },
  { slug: 'single', name: 'Single loop (test)', cents: 800 },
];

async function stripe(path, params) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${path}: ${data.error?.message ?? res.status}`);
  if (data.livemode !== false) throw new Error(`${path}: expected a test-mode object`);
  return data;
}

const prices = {};
for (const loop of LOOPS) {
  const product = await stripe('products', { name: loop.name, 'metadata[delivery_product]': loop.slug });
  const price = await stripe('prices', { product: product.id, currency: 'usd', unit_amount: String(loop.cents) });
  const link = await stripe('payment_links', {
    'line_items[0][price]': price.id,
    'line_items[0][quantity]': '1',
    'after_completion[type]': 'redirect',
    'after_completion[redirect][url]': `${base}/thanks/${loop.slug}?session_id={CHECKOUT_SESSION_ID}`,
    'metadata[delivery_product]': loop.slug,
  });
  prices[price.id] = loop.slug;
  console.log(`${loop.slug}: ${link.url}`);
}
console.log('\nDELIVERY_PRICES (preview var in wrangler.jsonc, public ids):');
console.log(JSON.stringify(prices));
