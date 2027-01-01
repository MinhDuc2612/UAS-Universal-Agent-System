import { randomUUID } from 'node:crypto';

const paypalOrigin = 'https://api-m.sandbox.paypal.com';
const prices = { plus: 8, pro: 20, max: 50 };

async function paypal(path, { method = 'GET', token, body } = {}) {
  const { PAYPAL_SANDBOX_CLIENT_ID: id, PAYPAL_SANDBOX_CLIENT_SECRET: secret } = process.env;
  const response = await fetch(paypalOrigin + path, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: token ? 'Bearer ' + token : 'Basic ' + Buffer.from(id + ':' + secret).toString('base64'),
      'Content-Type': token ? 'application/json' : 'application/x-www-form-urlencoded',
      ...(token && method === 'POST' ? { 'PayPal-Request-Id': randomUUID() } : {}),
    },
    body: token && body ? JSON.stringify(body) : body,
  });
  if (!response.ok) throw new Error('PayPal sandbox request failed');
  return response.json();
}

function matchingPlan(plan, price) {
  const [cycle] = plan.billing_cycles ?? [];
  const amount = cycle?.pricing_scheme?.fixed_price;
  const setupFee = plan.payment_preferences?.setup_fee;
  return (
    plan.status === 'ACTIVE' &&
    plan.billing_cycles?.length === 1 &&
    cycle.tenure_type === 'REGULAR' &&
    cycle.total_cycles === 0 &&
    cycle.frequency.interval_unit === 'MONTH' &&
    cycle.frequency.interval_count === 1 &&
    amount?.currency_code === 'USD' &&
    Number(amount.value) === price &&
    Number(setupFee?.value ?? 0) === 0 &&
    Number(plan.taxes?.percentage ?? 0) === 0
  );
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const relativeUrl = new URL(req.url, 'http://localhost');
  const params = relativeUrl.searchParams;
  const redirect = (location) => {
    res.writeHead(303, { Location: location }).end();
  };

  const {
    UAS_PAYPAL_SANDBOX,
    UAS_PLANS_ORIGIN,
    PAYPAL_SANDBOX_CLIENT_ID,
    PAYPAL_SANDBOX_CLIENT_SECRET,
    PAYPAL_SANDBOX_PLUS_PLAN_ID,
    PAYPAL_SANDBOX_PRO_PLAN_ID,
    PAYPAL_SANDBOX_MAX_PLAN_ID,
    VERCEL_ENV,
  } = process.env;
  const plans = {
    plus: PAYPAL_SANDBOX_PLUS_PLAN_ID,
    pro: PAYPAL_SANDBOX_PRO_PLAN_ID,
    max: PAYPAL_SANDBOX_MAX_PLAN_ID,
  };
  const origin = URL.canParse(UAS_PLANS_ORIGIN) ? new URL(UAS_PLANS_ORIGIN) : undefined;
  const enabled =
    UAS_PAYPAL_SANDBOX === '1' &&
    VERCEL_ENV !== 'production' &&
    origin?.protocol === 'https:' &&
    PAYPAL_SANDBOX_CLIENT_ID &&
    PAYPAL_SANDBOX_CLIENT_SECRET;
  const sandboxPlans = enabled ? Object.keys(plans).filter((name) => /^P-[A-Z0-9]+$/.test(plans[name])) : [];

  if (req.method === 'GET' && !params.has('return')) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ sandboxPlans }));
    return;
  }
  const home = '/plans.html?checkout=';
  if (req.method === 'POST') {
    const name = params.get('plan');
    if (!sandboxPlans.includes(name) || req.headers.origin !== origin?.origin) return redirect(home + 'unavailable');
    try {
      const { access_token: token } = await paypal('/v1/oauth2/token', {
        method: 'POST',
        body: 'grant_type=client_credentials',
      });
      const planId = plans[name];
      const plan = await paypal('/v1/billing/plans/' + planId, { token });
      if (!matchingPlan(plan, prices[name])) return redirect(home + 'unavailable');
      const subscription = await paypal('/v1/billing/subscriptions', {
        method: 'POST',
        token,
        body: {
          plan_id: planId,
          application_context: {
            brand_name: 'UAS Sandbox',
            user_action: 'SUBSCRIBE_NOW',
            shipping_preference: 'NO_SHIPPING',
            return_url: origin.origin + '/api/paypal?return=1',
            cancel_url: origin.origin + home + 'cancelled',
          },
        },
      });
      const approve = new URL(subscription.links.find((link) => link.rel === 'approve').href);
      if (approve.origin !== 'https://www.sandbox.paypal.com' || !/^I-[A-Z0-9]+$/.test(subscription.id)) {
        return redirect(home + 'unavailable');
      }
      res.setHeader(
        'Set-Cookie',
        'uas_sandbox_subscription=' +
          subscription.id +
          '; Path=/api/paypal; Max-Age=1800; Secure; HttpOnly; SameSite=Lax'
      );
      return redirect(approve.href);
    } catch {
      return redirect(home + 'unavailable');
    }
  }

  if (req.method === 'GET') {
    const id = req.headers.cookie?.match(/(?:^|;\s*)uas_sandbox_subscription=(I-[A-Z0-9]+)(?:;|$)/)?.[1];
    if (!sandboxPlans.length || !id) return redirect(home + 'pending');
    try {
      const { access_token: token } = await paypal('/v1/oauth2/token', {
        method: 'POST',
        body: 'grant_type=client_credentials',
      });
      const subscription = await paypal('/v1/billing/subscriptions/' + id, { token });
      const active =
        subscription.status === 'ACTIVE' && sandboxPlans.some((name) => plans[name] === subscription.plan_id);
      return redirect(home + (active ? 'active' : 'pending'));
    } catch {
      return redirect(home + 'pending');
    }
  }

  res.writeHead(405, { Allow: 'GET, POST' }).end();
}
