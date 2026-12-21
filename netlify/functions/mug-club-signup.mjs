import crypto from 'node:crypto';
import fetch from 'node-fetch';
import { getStore } from '@netlify/blobs';

const SQUARE_ENV = String(process.env.SQUARE_ENVIRONMENT || 'production').toLowerCase();
const API = SQUARE_ENV === 'sandbox'
  ? 'https://connect.squareupsandbox.com'
  : 'https://connect.squareup.com';
const SQUARE_TOKEN = process.env.SQUARE_ACCESS_TOKEN;
const SQUARE_LOCATION = process.env.SQUARE_LOCATION_ID;
const VERSION = '2026-12-16';
const STORE_NAME = 'howzit-mug-club';
const PAYMENT_NOTE_PREFIX = 'HOWZIT-MUG-CLUB-2027:';
// Must match the slot loop in square-webhook.mjs and mug-club-availability.mjs.
const CAPACITY = 15;
// Private invite link (/mug-club/?invite=CODE) for the pre-existing interest
// list. The code lives only in the Netlify env var, never in this public repo.
const INVITE_CODE = String(process.env.MUG_CLUB_INVITE_CODE || '').trim();
function isValidInvite(value) {
  const given = String(value || '').trim();
  if (!INVITE_CODE || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(INVITE_CODE);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Internal heads-up for Howzit when checkout cannot start. Deliberately carries
// no customer name or email: just when, where it failed and Square's reason.
async function alertCheckoutFailure(reason, reference) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return;
  const when = new Date().toLocaleString('en-US', { timeZone: 'Pacific/Honolulu', dateStyle: 'medium', timeStyle: 'short' });
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', 'Idempotency-Key': 'mug-club-checkout-failed-' + reference },
      body: JSON.stringify({
        from: process.env.MUG_CLUB_FROM_EMAIL || 'Howzit Mug Club <orders@notify.howzitbrewing.com>',
        to: [process.env.MUG_CLUB_NOTIFY_EMAIL || 'nitsuj@gmail.com'],
        subject: 'Mug Club checkout failed to start (' + when + ' HST)',
        text: [
          'A Mug Club signup could not reach Square checkout.',
          '',
          'When: ' + when + ' HST',
          'Reason: ' + reason,
          'Reference: ' + reference,
          '',
          'The customer saw an error and was not charged. Check Netlify > mug-club-signup logs for this reference.'
        ].join('\n')
      })
    });
    if (!response.ok) console.error('Mug Club checkout failure alert not sent', { status: response.status });
  } catch (error) {
    console.error('Mug Club checkout failure alert not sent', { message: error.message });
  }
}

function json(statusCode, body) {
  return new Response(JSON.stringify(body), { status: statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
function clean(value) { return String(value == null ? '' : value).trim(); }
async function square(path, body) {
  const response = await fetch(API + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + SQUARE_TOKEN, 'Content-Type': 'application/json', 'Square-Version': VERSION },
    body: JSON.stringify(body)
  });
  const data = await response.json().catch(function () { return {}; });
  if (!response.ok) {
    const error = new Error('Square API ' + response.status);
    error.status = response.status;
    error.errors = data.errors || [];
    throw error;
  }
  return data;
}
export default async function (req) {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!SQUARE_TOKEN || !SQUARE_LOCATION) {
    const reference = crypto.randomUUID();
    await alertCheckoutFailure('Square access token or location ID is not configured on this Netlify project (' + (req.headers.get('host') || 'unknown host') + ').', reference);
    return json(503, { error: 'Checkout is temporarily unavailable. Please contact Howzit.', code: 'CHECKOUT_UNAVAILABLE', reference });
  }

  let body;
  try { body = await req.json(); } catch (error) { return json(400, { error: 'We could not read your signup. Please refresh the page and try again.', code: 'INVALID_SIGNUP' }); }

  const signupId = clean(body.signupId);
  const firstName = clean(body.firstName);
  const lastName = clean(body.lastName);
  const email = clean(body.email).toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return json(400, { error: 'Please double-check your email address.', code: 'INVALID_EMAIL' });
  if (!/^[0-9a-f-]{36}$/i.test(signupId) || !firstName || !lastName || body.consent !== true) {
    return json(400, { error: 'Please complete your name and membership authorization.', code: 'INVALID_SIGNUP' });
  }
  if (firstName.length > 80 || lastName.length > 80 || email.length > 180) return json(400, { error: 'Please shorten your name or email address and try again.', code: 'INVALID_SIGNUP' });

  const invited = body.invite ? isValidInvite(body.invite) : false;
  if (body.invite && !invited) {
    return json(403, { error: 'That invite link is not valid. Please check the link Howzit sent you, or contact Howzit.', code: 'INVALID_INVITE' });
  }

  let store = null;
  const key = 'member/' + signupId;
  let stage = 'initializing signup storage';
  try {
    store = getStore({ name: STORE_NAME, consistency: 'strong' });

    stage = 'checking for an existing signup';
    const existingText = await store.get(key);
    if (existingText) return json(409, { error: 'This signup has already been started. Please return to your original checkout or contact Howzit.', code: 'SIGNUP_EXISTS' });

    // Stop before anyone is charged when every membership is already claimed.
    // The webhook still refunds a deposit if the last spot goes while someone
    // is on the Square page.
    stage = 'checking membership availability';
    const claimed = invited ? { blobs: [] } : await store.list({ prefix: 'slot/' });
    if ((claimed.blobs || []).length >= CAPACITY) {
      return json(409, { error: 'All ' + CAPACITY + ' Mug Club memberships have been claimed.', code: 'SOLD_OUT' });
    }

    // Reuse the customer's existing Square profile so retries and returning
    // merch customers do not create duplicates in the Customer Directory.
    stage = 'looking up Square customer';
    const searchResult = await square('/v2/customers/search', {
      limit: 1,
      query: { filter: { email_address: { exact: email } } }
    });
    let customerId = searchResult.customers && searchResult.customers[0] && searchResult.customers[0].id;
    if (!customerId) {
      stage = 'creating Square customer';
      const customerResult = await square('/v2/customers', {
        idempotency_key: 'mcc-' + signupId.replace(/-/g, ''),
        given_name: firstName,
        family_name: lastName,
        email_address: email,
        reference_id: 'HOWZIT-MUG-CLUB-2027-' + signupId.slice(0, 8),
        note: 'Howzit Brewing 2027 Mug Club applicant. Customer authorized card storage and one future balance charge on January 1, 2027.'
      });
      customerId = customerResult.customer.id;
    }
    const record = {
      signupId, firstName, lastName, email, customerId,
      status: 'pending_payment',
      createdAt: new Date().toISOString(),
      depositAmountCents: 500,
      balanceAmountCents: 49500,
      annualChargeDate: '2027-01-01',
      consentTextVersion: 'mug-club-2027-v2-hosted-checkout',
      consentedAt: new Date().toISOString(),
      consent: true,
      invited
    };

    stage = 'saving the signup record';
    const saved = await store.set(key, JSON.stringify(record), { onlyIfNew: true });
    if (!saved.modified) return json(409, { error: 'This signup has already been started. Please return to your original checkout or contact Howzit.', code: 'SIGNUP_EXISTS' });

    stage = 'creating Square-hosted payment link';
    const linkResult = await square('/v2/online-checkout/payment-links', {
      idempotency_key: 'mcl-' + signupId.replace(/-/g, ''),
      quick_pay: {
        // Square's checkout page shows this title at the top; it is the only text
        // we control there, so it carries the Square Pay warning too.
        name: 'Mug Club $5 Deposit — Due to a Square bug, TYPE IN YOUR CARD (do not use a saved Square Pay card)',
        price_money: { amount: 500, currency: 'USD' },
        location_id: SQUARE_LOCATION
      },
      checkout_options: {
        allow_tipping: false,
        // Howzit has no Square marketing coupons; hide the box so the deposit stays $5.
        enable_coupon: false,
        accepted_payment_methods: {
          apple_pay: false,
          google_pay: false,
          cash_app_pay: false,
          afterpay_clearpay: false,
          bank_account: false
        },
        redirect_url: 'https://www.howzitbrewing.com/mug-club/?mug-club=return&signupId=' + encodeURIComponent(signupId)
      },
      pre_populated_data: { buyer_email: email },
      payment_note: PAYMENT_NOTE_PREFIX + signupId
    });
    const paymentLink = linkResult.payment_link || {};
    const checkoutUrl = paymentLink.long_url || paymentLink.url;
    if (!checkoutUrl) throw new Error('Square did not return a checkout URL');

    record.paymentLinkId = paymentLink.id || null;
    record.paymentOrderId = paymentLink.order_id || null;
    record.checkoutCreatedAt = new Date().toISOString();
    stage = 'saving the Square checkout details';
    await store.set(key, JSON.stringify(record));
    return json(200, { ok: true, checkoutUrl: checkoutUrl });
  } catch (error) {
    const squareDetails = (error.errors || []).map(function (item) {
      return [item.category, item.code, item.detail].filter(Boolean).join(' / ');
    }).filter(Boolean);
    console.error('Mug Club hosted checkout creation failed', { signupId, stage, message: error.message, status: error.status || null, errors: error.errors || [] });
    if (store) {
      try {
        const currentText = await store.get(key);
        if (currentText) {
          const current = JSON.parse(currentText);
          current.status = 'checkout_creation_failed';
          current.updatedAt = new Date().toISOString();
          await store.set(key, JSON.stringify(current));
        }
      } catch (cleanupError) {
        console.error('Mug Club signup cleanup failed', { signupId, message: cleanupError.message });
      }
    }
    const invalidEmail = (error.errors || []).some(function (item) {
      return item.code === 'INVALID_EMAIL_ADDRESS';
    });
    if (!invalidEmail) {
      const squareReason = squareDetails.length ? squareDetails.join('; ') : error.message;
      await alertCheckoutFailure('Failed while ' + stage + ': ' + squareReason, signupId);
    }
    if (invalidEmail) {
      return json(400, { code: 'INVALID_EMAIL', error: 'Please double-check your email address.', reference: signupId });
    }
    return json(502, {
      code: 'CHECKOUT_FAILED',
      error: 'We could not start Square checkout. Please try again, or contact Howzit if the problem continues.',
      reference: signupId
    });
  }
}
