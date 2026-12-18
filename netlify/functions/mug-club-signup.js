const crypto = require('crypto');
const fetch = require('node-fetch');

const SQUARE_ENV = String(process.env.SQUARE_ENVIRONMENT || 'production').toLowerCase();
const API = SQUARE_ENV === 'sandbox'
  ? 'https://connect.squareupsandbox.com'
  : 'https://connect.squareup.com';
const SQUARE_TOKEN = process.env.SQUARE_ACCESS_TOKEN;
const SQUARE_LOCATION = process.env.SQUARE_LOCATION_ID;
const VERSION = '2026-12-16';
const STORE_NAME = 'howzit-mug-club';
const PAYMENT_NOTE_PREFIX = 'HOWZIT-MUG-CLUB-2027:';

function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) };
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
async function getStore(event) {
  const blobs = await import('@netlify/blobs');
  blobs.connectLambda(event);
  return blobs.getStore({ name: STORE_NAME, consistency: 'strong' });
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!SQUARE_TOKEN || !SQUARE_LOCATION) return json(503, { error: 'Mug Club Square credentials are not configured yet.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (error) { return json(400, { error: 'Invalid signup request.' }); }

  const signupId = clean(body.signupId);
  const firstName = clean(body.firstName);
  const lastName = clean(body.lastName);
  const email = clean(body.email).toLowerCase();
  if (!/^[0-9a-f-]{36}$/i.test(signupId) || !firstName || !lastName ||
      !/^\S+@\S+\.\S+$/.test(email) || body.consent !== true) {
    return json(400, { error: 'Please complete your name, email and membership authorization.' });
  }
  if (firstName.length > 80 || lastName.length > 80 || email.length > 180) return json(400, { error: 'Some signup information is too long.' });
  if (clean(body.website)) return json(200, { ok: true });

  let store = null;
  const key = 'member/' + signupId;
  let stage = 'initializing signup storage';
  try {
    store = await getStore(event);

    stage = 'checking for an existing signup';
    const existingText = await store.get(key);
    if (existingText) return json(409, { error: 'This signup has already been started. Please return to your original checkout or contact Howzit.' });

    stage = 'creating Square customer';
    const customerResult = await square('/v2/customers', {
      idempotency_key: 'mcc-' + signupId.replace(/-/g, ''),
      given_name: firstName,
      family_name: lastName,
      email_address: email,
      reference_id: 'HOWZIT-MUG-CLUB-2027-' + signupId.slice(0, 8),
      note: 'Howzit Brewing 2027 Mug Club applicant. Customer authorized card storage and one future balance charge on January 1, 2027.'
    });
    const customerId = customerResult.customer.id;
    const record = {
      signupId, firstName, lastName, email, customerId,
      status: 'pending_payment',
      createdAt: new Date().toISOString(),
      depositAmountCents: 500,
      balanceAmountCents: 49500,
      annualChargeDate: '2027-01-01',
      consentTextVersion: 'mug-club-2027-v2-hosted-checkout',
      consentedAt: new Date().toISOString(),
      consent: true
    };

    stage = 'saving the signup record';
    const saved = await store.set(key, JSON.stringify(record), { onlyIfNew: true });
    if (!saved.modified) return json(409, { error: 'This signup has already been started. Please try your original checkout.' });

    stage = 'creating Square-hosted payment link';
    const linkResult = await square('/v2/online-checkout/payment-links', {
      idempotency_key: 'mcl-' + signupId.replace(/-/g, ''),
      quick_pay: {
        name: 'Howzit 2027 Mug Club — $5 Deposit',
        price_money: { amount: 500, currency: 'USD' },
        location_id: SQUARE_LOCATION
      },
      checkout_options: {
        allow_tipping: false,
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
    return json(502, {
      error: 'Checkout failed while ' + stage + ': ' + (squareDetails.length ? squareDetails.join('; ') : (error.message || 'Unknown error'))
    });
  }
};
