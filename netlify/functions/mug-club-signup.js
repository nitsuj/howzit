const crypto = require('crypto');
const fetch = require('node-fetch');

const API = process.env.SQUARE_ENVIRONMENT === 'sandbox'
  ? 'https://connect.squareupsandbox.com'
  : 'https://connect.squareup.com';
const VERSION = '2026-12-16';
const STORE_NAME = 'howzit-mug-club';

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body)
  };
}
function clean(value) { return String(value == null ? '' : value).trim(); }
async function square(path, body) {
  const response = await fetch(API + path, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.SQUARE_ACCESS_TOKEN,
      'Content-Type': 'application/json',
      'Square-Version': VERSION
    },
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
async function getStore() {
  const blobs = await import('@netlify/blobs');
  return blobs.getStore({ name: STORE_NAME, consistency: 'strong' });
}
async function sendEmail(to, subject, text) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return;
  const from = process.env.MUG_CLUB_FROM_EMAIL ||
    'Howzit Mug Club <orders@notify.howzitbrewing.com>';
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: Array.isArray(to) ? to : [to], subject, text })
  });
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!process.env.SQUARE_ACCESS_TOKEN || !process.env.SQUARE_LOCATION_ID) {
    return json(503, { error: 'Payment processing is not configured yet.' });
  }
  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch (error) { return json(400, { error: 'Invalid signup request.' }); }

  const signupId = clean(body.signupId);
  const firstName = clean(body.firstName);
  const lastName = clean(body.lastName);
  const email = clean(body.email).toLowerCase();
  const postalCode = clean(body.postalCode);
  const paymentToken = clean(body.paymentToken);

  if (!/^[0-9a-f-]{36}$/i.test(signupId) || !firstName || !lastName ||
      !/^\S+@\S+\.\S+$/.test(email) || !postalCode || !paymentToken ||
      body.consent !== true) {
    return json(400, { error: 'Please complete all fields and authorize the membership payment.' });
  }
  if (firstName.length > 80 || lastName.length > 80 || email.length > 180 ||
      postalCode.length > 10 || paymentToken.length > 20000) {
    return json(400, { error: 'Some signup information is too long.' });
  }
  if (clean(body.website)) return json(200, { ok: true });

  let store;
  const key = 'member/' + signupId;
  let payment = null;
  let reservedSlot = null;
  let depositRefunded = false;
  try {
    store = await getStore();
    const existingText = await store.get(key);
    if (existingText) {
      const existing = JSON.parse(existingText);
      if (['paid', 'complete'].includes(existing.status)) return json(200, { ok: true, alreadyCompleted: true });
      return json(409, { error: 'This signup is already being processed. If you were charged, please contact Howzit before trying again.' });
    }

    // Each place is a unique key created conditionally, so concurrent requests
    // cannot claim the same place.
    for (let slot = 1; slot <= 15; slot += 1) {
      const slotKey = 'slot/' + String(slot).padStart(2, '0');
      const reservation = await store.set(slotKey, signupId, { onlyIfNew: true });
      if (reservation.modified) {
        reservedSlot = slotKey;
        break;
      }
    }
    if (!reservedSlot) return json(409, { error: 'Sorry, all 15 Mug Club memberships have been claimed.' });

    const record = {
      signupId,
      firstName,
      lastName,
      email,
      status: 'processing',
      slot: Number(reservedSlot.slice(-2)),
      createdAt: new Date().toISOString(),
      depositAmountCents: 500,
      balanceAmountCents: 49500,
      annualChargeDate: '2027-01-01',
      consentTextVersion: 'mug-club-2027-v1',
      consentedAt: new Date().toISOString(),
      consent: true
    };
    const write = await store.set(key, JSON.stringify(record), { onlyIfNew: true });
    if (!write.modified) {
      await store.delete(reservedSlot);
      return json(409, { error: 'This signup is already being processed. Please contact Howzit if you need help.' });
    }

    const customerResult = await square('/v2/customers', {
      idempotency_key: 'mcc-' + signupId.replace(/-/g, ''),
      given_name: firstName,
      family_name: lastName,
      email_address: email,
      reference_id: 'HOWZIT-MUG-CLUB-2027-' + signupId.slice(0, 8),
      note: 'Howzit Brewing 2027 Mug Club applicant. Future one-time balance charge authorized for 2027-01-01.'
    });
    const customerId = customerResult.customer.id;

    payment = await square('/v2/payments', {
      idempotency_key: 'mcp-' + signupId.replace(/-/g, ''),
      source_id: paymentToken,
      amount_money: { amount: 500, currency: 'USD' },
      location_id: process.env.SQUARE_LOCATION_ID,
      customer_id: customerId,
      autocomplete: true,
      reference_id: 'HOWZIT-MUG-CLUB-2027-' + signupId.slice(0, 8),
      note: 'Howzit Mug Club 2027: $5 entry deposit'
    });
    if (!payment.payment || payment.payment.status !== 'COMPLETED') {
      throw new Error('The $5 deposit payment was not completed.');
    }

    let card;
    try {
      card = await square('/v2/cards', {
        idempotency_key: 'mcard-' + signupId.replace(/-/g, ''),
        source_id: payment.payment.id,
        card: {
          customer_id: customerId,
          cardholder_name: firstName + ' ' + lastName,
          billing_address: { postal_code: postalCode, country: 'US' },
          reference_id: 'HOWZIT-MUG-CLUB-2027-' + signupId.slice(0, 8)
        }
      });
    } catch (cardError) {
      try {
        await square('/v2/refunds', {
          idempotency_key: 'mcrefund-' + signupId.replace(/-/g, ''),
          payment_id: payment.payment.id,
          amount_money: { amount: 500, currency: 'USD' },
          reason: 'Mug Club card could not be saved for the January 1 balance payment'
        });
        depositRefunded = true;
      } catch (refundError) {
        console.error('Mug Club deposit refund failed', {
          signupId, message: refundError.message, errors: refundError.errors || []
        });
      }
      throw cardError;
    }

    record.status = 'paid';
    record.customerId = customerId;
    record.cardId = card.card.id;
    record.depositPaymentId = payment.payment.id;
    record.cardLast4 = card.card.last_4 || null;
    record.cardBrand = card.card.card_brand || null;
    record.updatedAt = new Date().toISOString();
    await store.set(key, JSON.stringify(record));

    const ownerEmail = process.env.MUG_CLUB_NOTIFY_EMAIL || 'nitsuj@gmail.com';
    await Promise.all([
      sendEmail(email, 'You’re in — Howzit 2027 Mug Club', [
        'Aloha ' + firstName + ',',
        '',
        'Your $5 Howzit 2027 Mug Club deposit has been received. You have secured place ' + record.slot + ' of 15.',
        'The remaining $495 plus applicable taxes will be charged one time to your saved card on January 1, 2027.',
        'There is no automatic renewal.',
        '',
        'Mahalo,',
        'Howzit Brewing'
      ].join('\\n')),
      sendEmail(ownerEmail, 'New Howzit Mug Club 2027 signup (' + record.slot + ' of 15)', [
        firstName + ' ' + lastName,
        email,
        'Place: ' + record.slot + ' of 15',
        'Deposit payment: ' + payment.payment.id,
        'Square customer: ' + customerId,
        'Card: ' + (card.card.card_brand || 'Card') + ' ending ' + (card.card.last_4 || 'unknown'),
        'Future one-time balance charge: $495 plus tax on 2027-01-01'
      ].join('\\n'))
    ]);

    return json(200, { ok: true, slot: record.slot, capacity: 15 });
  } catch (error) {
    console.error('Mug Club signup failed', {
      signupId,
      message: error && error.message,
      squareErrors: error && error.errors ? error.errors : []
    });
    if (store) {
      try {
        const currentText = await store.get(key);
        const current = currentText ? JSON.parse(currentText) : { signupId };
        const paymentCompleted = Boolean(payment && payment.payment && payment.payment.status === 'COMPLETED');
        current.status = paymentCompleted && !depositRefunded ? 'payment_needs_review' : 'failed';
        current.updatedAt = new Date().toISOString();
        await store.set(key, JSON.stringify(current));
        if ((!paymentCompleted || depositRefunded) && reservedSlot) {
          await store.delete(reservedSlot);
          await store.delete(key);
        }
      } catch (storeError) {
        console.error('Mug Club signup status update failed', storeError);
      }
    }
    return json(502, {
      error: 'We could not complete your signup. If you see a $5 charge, please contact Howzit before submitting again.'
    });
  }
};