const fetch = require('node-fetch');

const MUG_CLUB_ENV = String(process.env.MUG_CLUB_SQUARE_ENVIRONMENT || process.env.SQUARE_ENVIRONMENT || 'production').toLowerCase();
const API = MUG_CLUB_ENV === 'sandbox'
  ? 'https://connect.squareupsandbox.com'
  : 'https://connect.squareup.com';
const SQUARE_TOKEN = process.env.MUG_CLUB_SQUARE_ACCESS_TOKEN || process.env.SQUARE_ACCESS_TOKEN;
const SQUARE_LOCATION = process.env.MUG_CLUB_SQUARE_LOCATION_ID || process.env.SQUARE_LOCATION_ID;
const VERSION = '2026-12-16';

async function square(path, body) {
  const response = await fetch(API + path, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + SQUARE_TOKEN,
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
  return blobs.getStore({ name: 'howzit-mug-club', consistency: 'strong' });
}
async function notify(subject, text) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return;
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.MUG_CLUB_FROM_EMAIL || 'Howzit Mug Club <orders@notify.howzitbrewing.com>',
      to: [process.env.MUG_CLUB_NOTIFY_EMAIL || 'nitsuj@gmail.com'],
      subject,
      text
    })
  });
}

exports.config = { schedule: '0 10 1-7 1 *' };

exports.handler = async function () {
  if (MUG_CLUB_ENV !== 'sandbox' && process.env.MUG_CLUB_LIVE_SIGNUPS !== 'true') {
    console.log('Mug Club scheduled charge skipped: live Mug Club payments are disabled.');
    return { statusCode: 200, body: 'Mug Club live payments are disabled' };
  }
  if (!SQUARE_TOKEN || !SQUARE_LOCATION) {
    console.error('Mug Club scheduled charge skipped: Square is not configured.');
    return { statusCode: 503, body: 'Square is not configured' };
  }
  const todayHawaii = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Pacific/Honolulu', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
  if (!todayHawaii.startsWith('2027-01-')) return { statusCode: 200, body: 'Outside the 2027 charge window' };

  const store = await getStore();
  const listing = await store.list({ prefix: 'member/' });
  let processed = 0;
  for (const entry of listing.blobs || []) {
    const raw = await store.get(entry.key);
    if (!raw) continue;
    const member = JSON.parse(raw);
    if (!['paid', 'tax_setup_required'].includes(member.status)) continue;
    if (member.annualChargePaymentId) continue;

    try {
      const orderResult = await square('/v2/orders', {
        idempotency_key: 'mco-' + member.signupId.replace(/-/g, '') + todayHawaii.replace(/-/g, ''),
        order: {
          location_id: SQUARE_LOCATION,
          customer_id: member.customerId,
          reference_id: 'HOWZIT-MUG-CLUB-2027-' + member.signupId.slice(0, 8),
          line_items: [{
            name: 'Howzit Mug Club 2027 — remaining membership balance',
            quantity: '1',
            base_price_money: { amount: 49500, currency: 'USD' }
          }],
          pricing_options: { auto_apply_taxes: true }
        }
      });
      const order = orderResult.order || {};
      const taxes = order.taxes || [];
      const hasAdditiveTax = taxes.some(function (tax) {
        return tax.inclusion_type === 'ADDITIVE' &&
          Number(tax.applied_money && tax.applied_money.amount || 0) > 0;
      });
      const totalCents = Number(order.total_money && order.total_money.amount || 0);
      if (!hasAdditiveTax || totalCents <= 49500) {
        member.status = 'tax_setup_required';
        member.taxSetupCheckedAt = new Date().toISOString();
        await store.set(entry.key, JSON.stringify(member));
        if (!member.taxSetupAlertSent) {
          await notify('Mug Club balance charge needs tax setup', [
            member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
            'Square did not apply an additive tax to the $495 balance order. No balance payment was taken.',
            'Check the Square Catalog tax configuration for a tax that applies to custom amounts, then review this member.'
          ].join('\n'));
          member.taxSetupAlertSent = true;
          await store.set(entry.key, JSON.stringify(member));
        }
        continue;
      }

      const paymentResult = await square('/v2/payments', {
        idempotency_key: 'mc27-' + member.signupId.replace(/-/g, ''),
        source_id: member.cardId,
        amount_money: order.total_money,
        order_id: order.id,
        location_id: process.env.SQUARE_LOCATION_ID,
        customer_id: member.customerId,
        autocomplete: true,
        reference_id: 'HOWZIT-MUG-CLUB-2027-' + member.signupId.slice(0, 8),
        note: 'Howzit Mug Club 2027: one-time remaining balance plus applicable tax'
      });
      const payment = paymentResult.payment || {};
      if (payment.status !== 'COMPLETED') throw new Error('Square did not complete the annual balance payment.');

      member.status = 'complete';
      member.annualChargePaymentId = payment.id;
      member.annualChargeOrderId = order.id;
      member.annualChargeAmountCents = totalCents;
      member.annualChargedAt = new Date().toISOString();
      await store.set(entry.key, JSON.stringify(member));
      await notify('Howzit Mug Club balance paid', [
        member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
        '2027 balance payment completed: $' + (totalCents / 100).toFixed(2),
        'Payment: ' + payment.id
      ].join('\n'));
      processed += 1;
    } catch (error) {
      console.error('Mug Club annual charge failed', {
        signupId: member.signupId,
        message: error.message,
        errors: error.errors || []
      });
      member.status = 'charge_failed';
      member.chargeFailureAt = new Date().toISOString();
      member.chargeFailureMessage = error.message;
      await store.set(entry.key, JSON.stringify(member));
      await notify('Howzit Mug Club balance charge failed', [
        member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
        'The one-time $495 plus tax balance payment was not completed.',
        'Please follow up manually in Square.',
        'Error: ' + error.message
      ].join('\n'));
    }
  }
  return { statusCode: 200, body: 'Mug Club charges processed: ' + processed };
};