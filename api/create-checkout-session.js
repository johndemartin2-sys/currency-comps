// api/create-checkout-session.js
// Vercel serverless function: creates a Stripe Checkout Session in subscription mode.
// Secrets come from Vercel environment variables, never hard-coded.
//
// Product-aware: supports "currency", "coins", and "bundle" (currency + coins).
// Email is REQUIRED so we can look up / create a single Stripe customer per
// email and reliably block duplicate subscriptions. userId is optional (present
// when the buyer is logged into Supabase); the account/entitlements are
// reconciled by the webhook (by email or stripe_customer_id).

const Stripe = require("stripe");
const { createClient } = require("@supabase/supabase-js");
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Service-role client (server-side only) used to record the Stripe customer id
// on the profile as soon as checkout is opened. Lazily created so a missing
// env var can never break checkout itself.
let _supabase = null;
function getSupabase() {
  if (_supabase) return _supabase;
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  _supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  return _supabase;
}

// Write profiles.stripe_customer_id for the logged-in user at checkout-open.
// - Only writes when the stored value is null or different (no-op if it matches).
// - Never touches subscription_status: it stays "inactive" until the webhook
//   confirms payment. (id present + inactive = opened checkout, didn't pay.)
// - Never throws: a bookkeeping failure must not block a customer from paying.
async function recordCustomerOnProfile(userId, customerId) {
  if (!userId || !customerId) return;
  try {
    const sb = getSupabase();
    if (!sb) {
      console.error("recordCustomerOnProfile: Supabase env not configured; skipping");
      return;
    }
    const { data: profile, error: readErr } = await sb
      .from("profiles")
      .select("id, stripe_customer_id")
      .eq("id", userId)
      .maybeSingle();
    if (readErr) throw readErr;
    if (!profile) {
      console.warn("recordCustomerOnProfile: no profile for user", userId);
      return;
    }
    if (profile.stripe_customer_id === customerId) return; // already correct
    const { error: writeErr } = await sb
      .from("profiles")
      .update({ stripe_customer_id: customerId, updated_at: new Date().toISOString() })
      .eq("id", userId);
    if (writeErr) throw writeErr;
  } catch (err) {
    console.error("recordCustomerOnProfile failed (checkout continues):", err.message || err);
  }
}

// Map each product+plan to its Stripe Price env var, and to the list of
// entitlement products that subscription grants.
const PRODUCTS = {
  currency: {
    grants: ["currency"],
    monthly: "STRIPE_PRICE_ID",
    annual: "STRIPE_PRICE_ID_ANNUAL",
  },
  coins: {
    grants: ["coins"],
    monthly: "STRIPE_PRICE_ID_COINS",
    annual: "STRIPE_PRICE_ID_COINS_ANNUAL",
  },
  bundle: {
    grants: ["currency", "coins"],
    monthly: "STRIPE_PRICE_ID_BUNDLE",
    annual: "STRIPE_PRICE_ID_BUNDLE_ANNUAL",
  },
};

// Free-day offer: a person who used the 24-hour email-link trial gets a fixed
// amount off the first year of the Currency annual plan, during the trial and
// for 24 hours after it ends. Off unless trial_codes.annual_offer_on is true
// and the Stripe coupon exists. The window is checked here, server-side.
// Never throws: if anything is missing, checkout proceeds at the normal price.
const TRIAL_ANNUAL_COUPON = process.env.STRIPE_COUPON_TRIAL_ANNUAL || "cc-freeday-annual-41";
async function trialAnnualOfferApplies(userId) {
  if (!userId) return false;
  try {
    const sb = getSupabase();
    if (!sb) return false;
    const { data, error } = await sb
      .from("trial_redemptions")
      .select("expires_at, code")
      .eq("user_id", userId)
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data || !data.expires_at) return false;
    const offerUntil = new Date(data.expires_at).getTime() + 24 * 60 * 60 * 1000;
    if (Date.now() >= offerUntil) return false;
    const { data: codeRow, error: codeErr } = await sb
      .from("trial_codes")
      .select("annual_offer_on")
      .eq("code", data.code)
      .maybeSingle();
    if (codeErr || !codeRow || !codeRow.annual_offer_on) return false;
    const coupon = await stripe.coupons.retrieve(TRIAL_ANNUAL_COUPON);
    return !!(coupon && coupon.valid);
  } catch (err) {
    console.error("trialAnnualOfferApplies failed (checkout continues at full price):", err.message || err);
    return false;
  }
}

// Send the customer back to whichever of our own addresses they came from, so
// checkout works the same on comps.jdmstrategy.com and currencycomps.com.
const SITE_HOSTS = ["comps.jdmstrategy.com", "currencycomps.com", "www.currencycomps.com"];
function siteBaseFor(req) {
  const h = String((req.headers && (req.headers["x-forwarded-host"] || req.headers.host)) || "")
    .split(",")[0].trim().toLowerCase();
  return "https://" + (SITE_HOSTS.indexOf(h) >= 0 ? h : "comps.jdmstrategy.com");
}

module.exports = async (req, res) => {
  const siteBase = siteBaseFor(req);
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  try {
    const body = req.body || {};
    const { userId, email, plan } = body;
    // Default to "currency" so existing callers keep working unchanged.
    const product = body.product || "currency";
    const cfg = PRODUCTS[product];
    if (!cfg) return res.status(400).json({ error: "Unknown product: " + product });

    // Email is required so we can dedupe customers/subscriptions reliably.
    if (!email || typeof email !== "string" || !email.includes("@")) {
      return res.status(400).json({ error: "A valid email is required to start checkout." });
    }

    // Email is required (validated above). Always reuse an existing customer for
  // this email, or create one, so the duplicate-subscription guard below can run
  // even in the pay-first flow. This prevents multiple customers/subscriptions
  // being created for the same email by rapid or repeated checkouts.
  let customerParam = {};
  const existing = await stripe.customers.list({ email: email, limit: 1 });
  if (existing.data.length) {
    customerParam.customer = existing.data[0].id;
  } else {
    const created = await stripe.customers.create({
      email: email,
      metadata: userId ? { supabase_user_id: userId } : {},
    });
    customerParam.customer = created.id;
  }

  // Record the Stripe customer on the profile now (before the checkout URL is
  // returned) so an abandoned checkout is distinguishable from never clicking.
  await recordCustomerOnProfile(userId, customerParam.customer);

  // Guard: if this customer already has an active/trialing subscription for
  // this product, do not create another one - send them to manage billing.
  {
    const subs = await stripe.subscriptions.list({
      customer: customerParam.customer,
      status: "all",
      limit: 20,
    });
    const wanted = cfg.grants.join(",");
    const dupe = subs.data.find(
      (s) =>
        (s.status === "active" || s.status === "trialing") &&
        s.metadata &&
        s.metadata.products === wanted
    );
    if (dupe) {
      return res.status(200).json({
        alreadySubscribed: true,
        error:
          "You already have an active subscription for this product. Use the Subscriptions link to manage your plan.",
      });
    }
  }

  // Choose monthly (default) or annual price for the selected product.
    const priceEnvName = plan === "annual" ? cfg.annual : cfg.monthly;
    const selectedPrice = process.env[priceEnvName];
    if (!selectedPrice) {
      return res.status(500).json({ error: "Missing price config: " + priceEnvName });
    }

    // Stripe accepts either a server-applied discount or the promo-code box, never both.
    const trialOffer =
      plan === "annual" && product === "currency" && (await trialAnnualOfferApplies(userId));

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      ...(trialOffer
        ? { discounts: [{ coupon: TRIAL_ANNUAL_COUPON }] }
        : { allow_promotion_codes: true }),
      ...customerParam,
      ...(userId ? { client_reference_id: userId } : {}),
      line_items: [{ price: selectedPrice, quantity: 1 }],
      subscription_data: {
        ...(plan === "monthly" ? { trial_period_days: 7 } : {}),
        metadata: {
          ...(userId ? { supabase_user_id: userId } : {}),
          products: cfg.grants.join(","),
        },
      },
      success_url:
        siteBase + "/currency_app.html?checkout=success&product=" +
        product +
        "&plan=" +
        (plan === "annual" ? "annual" : "monthly") +
        "&session_id={CHECKOUT_SESSION_ID}",
      cancel_url: siteBase + "/currency_app.html?checkout=cancel",
    });

    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error("create-checkout-session error:", err);
    return res.status(500).json({ error: err.message || "Checkout failed" });
  }
};
