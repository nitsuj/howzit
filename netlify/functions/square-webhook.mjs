import crypto from 'node:crypto';
import fetch from 'node-fetch';
import { getStore } from '@netlify/blobs';
import merchSquare from './_merch-square.js';
const { square } = merchSquare;

async function mugClubSquare(path, token, options) {
  const environment = String(process.env.SQUARE_ENVIRONMENT || 'production').toLowerCase();
  const api = environment === 'sandbox'
    ? 'https://connect.squareupsandbox.com'
    : 'https://connect.squareup.com';
  const squareToken = token;
  const response = await fetch(api + path, Object.assign({}, options || {}, {
    headers: Object.assign({
      Authorization: 'Bearer ' + squareToken,
      'Content-Type': 'application/json',
      'Square-Version': '2026-12-16'
    }, (options && options.headers) || {})
  }));
  const data = await response.json().catch(function () { return {}; });
  if (!response.ok) {
    const details = (data.errors || []).map(function (item) {
      return [item.code, item.detail, item.field ? '(field: ' + item.field + ')' : ''].filter(Boolean).join(' ');
    }).join('; ');
    const error = new Error('Square API ' + response.status + ' on ' + path + (details ? ': ' + details : ''));
    error.status = response.status;
    error.errors = data.errors || [];
    throw error;
  }
  return data;
}

const PUBLISHED_INVOICE_STATUSES = ['SCHEDULED', 'UNPAID', 'PAID'];

// Square can deliver the same payment webhook twice at once. If another run
// already published this member's invoice, treat that as success instead of
// alerting about a failure that did not happen.
async function recoverPublishedInvoice(store, memberKey, token) {
  const raw = await store.get(memberKey);
  if (!raw) return null;
  const saved = JSON.parse(raw);
  if (!saved.invoiceId) return null;
  const result = await mugClubSquare('/v2/invoices/' + encodeURIComponent(saved.invoiceId), token, { method: 'GET' });
  const invoice = result.invoice || {};
  if (!PUBLISHED_INVOICE_STATUSES.includes(invoice.status)) return null;
  saved.status = invoice.status === 'PAID' ? 'complete' : 'invoice_scheduled';
  saved.invoiceStatus = invoice.status;
  saved.invoiceNumber = invoice.invoice_number || saved.invoiceNumber || null;
  saved.invoiceSetupError = null;
  saved.updatedAt = new Date().toISOString();
  await store.set(memberKey, JSON.stringify(saved));
  return saved;
}


async function notifyMugClubOwner(subject, body, idempotencyKey) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return;
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
    body: JSON.stringify({
      from: process.env.MUG_CLUB_FROM_EMAIL || 'Howzit Mug Club <orders@notify.howzitbrewing.com>',
      to: [process.env.MUG_CLUB_NOTIFY_EMAIL || 'nitsuj@gmail.com'], subject, text: body
    })
  });
  if (!response.ok) throw new Error('Mug Club notification failed: Resend API ' + response.status);
}

async function createMugClubInvoice(member, signupId, token, store, memberKey) {
  const compactId = signupId.replace(/-/g, '');
  let order;
  if (member.invoiceOrderId) {
    const existingOrderResult = await mugClubSquare('/v2/orders/' + encodeURIComponent(member.invoiceOrderId), token, { method: 'GET' });
    order = existingOrderResult.order || {};
  } else {
    const orderResult = await mugClubSquare('/v2/orders', token, {
      method: 'POST',
      body: JSON.stringify({
        idempotency_key: 'mugclub-order-' + compactId,
        order: {
          location_id: process.env.SQUARE_LOCATION_ID,
          customer_id: member.customerId,
          reference_id: 'HOWZIT-MUG-CLUB-2027-' + signupId.slice(0, 8),
          line_items: [{ name: 'Howzit Mug Club 2027 — remaining membership balance', quantity: '1',
            base_price_money: { amount: 49500, currency: 'USD' } }],
          taxes: [{ uid: 'howzit-honolulu-get-2027', name: 'Honolulu GET (4.712%)',
            percentage: '4.712', scope: 'ORDER' }]
        }
      })
    });
    order = orderResult.order || {};
    if (!order.id) throw new Error('Square did not return the Mug Club balance order.');
    member.invoiceOrderId = order.id;
    await store.set(memberKey, JSON.stringify(member));
  }
  if (!order.id) throw new Error('The saved Mug Club balance order could not be retrieved.');
  const tax = (order.taxes || []).find(entry => entry.uid === 'howzit-honolulu-get-2027');
  const taxCents = Number(tax && tax.applied_money && tax.applied_money.amount || 0);
  const totalCents = Number(order.total_money && order.total_money.amount || 0);
  if (taxCents !== 2332 || totalCents !== 51832) {
    throw new Error('Square calculated an unexpected Mug Club total. Expected $518.32 ($495 + $23.32 GET); received $' +
      (totalCents / 100).toFixed(2) + ' total and $' + (taxCents / 100).toFixed(2) + ' tax. No invoice was published.');
  }

  let invoice;
  if (member.invoiceId) {
    const existingInvoiceResult = await mugClubSquare('/v2/invoices/' + encodeURIComponent(member.invoiceId), token, { method: 'GET' });
    invoice = existingInvoiceResult.invoice || {};
  } else {
    const invoiceResult = await mugClubSquare('/v2/invoices', token, {
      method: 'POST',
      body: JSON.stringify({
        // v2 key: the request body changed when invoice_number was added.
        idempotency_key: 'mugclub-invoice-v2-' + compactId,
        invoice: {
          location_id: process.env.SQUARE_LOCATION_ID,
          order_id: order.id,
          primary_recipient: { customer_id: member.customerId },
          delivery_method: 'EMAIL',
          payment_requests: [{ request_type: 'BALANCE', due_date: '2027-01-01',
            automatic_payment_source: 'CARD_ON_FILE', card_id: member.cardId, tipping_enabled: false }],
          accepted_payment_methods: { card: true, square_gift_card: false, bank_account: false,
            buy_now_pay_later: false, cash_app_pay: false },
          scheduled_at: '2027-01-01T10:00:00-10:00',
          // Our own unique number. Left blank, Square picks the next number in the
          // location's sequence, which can collide with a manually numbered invoice.
          invoice_number: 'MC2027-' + compactId.slice(0, 12).toUpperCase(),
          title: 'Howzit Mug Club 2027',
          description: 'Remaining membership balance: $495.00 plus Honolulu GET at 4.712%. One-time automatic card payment scheduled for January 1, 2027.',
          sale_or_service_date: '2027-01-01',
          store_payment_method_enabled: false
        }
      })
    });
    invoice = invoiceResult.invoice || {};
    if (!invoice.id) throw new Error('Square did not return a Mug Club invoice.');
    member.invoiceId = invoice.id;
    member.invoiceStatus = invoice.status || 'DRAFT';
    member.invoiceOrderId = order.id;
    await store.set(memberKey, JSON.stringify(member));
  }

  if (invoice.status === 'DRAFT') {
    try {
      const publishResult = await mugClubSquare('/v2/invoices/' + encodeURIComponent(invoice.id) + '/publish', token, {
        method: 'POST',
        body: JSON.stringify({ version: invoice.version, idempotency_key: 'mugclub-publish-' + compactId })
      });
      invoice = publishResult.invoice || {};
    } catch (publishError) {
      // A duplicate webhook run may have published it first (version mismatch).
      const latest = await mugClubSquare('/v2/invoices/' + encodeURIComponent(invoice.id), token, { method: 'GET' });
      if (!latest.invoice || !PUBLISHED_INVOICE_STATUSES.includes(latest.invoice.status)) throw publishError;
      invoice = latest.invoice;
    }
  }
  if (!invoice.id || !PUBLISHED_INVOICE_STATUSES.includes(invoice.status)) {
    throw new Error('Square did not confirm invoice publication. Status: ' + (invoice.status || 'unknown'));
  }
  member.status = invoice.status === 'PAID' ? 'complete' : 'invoice_scheduled';
  member.invoiceId = invoice.id;
  member.invoiceOrderId = order.id;
  member.invoiceNumber = invoice.invoice_number || null;
  member.invoiceAmountCents = totalCents;
  member.invoiceTaxCents = taxCents;
  member.invoiceDueDate = '2027-01-01';
  member.invoiceScheduledAt = '2027-01-01T10:00:00-10:00';
  member.invoiceTimezone = invoice.timezone;
  member.invoiceCreatedAt = member.invoiceCreatedAt || new Date().toISOString();
  member.invoiceStatus = invoice.status;
  member.invoiceSetupError = null;
  await store.set(memberKey, JSON.stringify(member));
  member.invoicePersisted = true;
  return invoice.id;
}
async function cancelMugClubInvoice(invoiceId, token) {
  const result = await mugClubSquare('/v2/invoices/' + encodeURIComponent(invoiceId), token, { method: 'GET' });
  const invoice = result.invoice || {};
  if (['SCHEDULED', 'UNPAID', 'PARTIALLY_PAID'].includes(invoice.status)) {
    await mugClubSquare('/v2/invoices/' + encodeURIComponent(invoiceId) + '/cancel', token, {
      method: 'POST', body: JSON.stringify({ version: invoice.version })
    });
    return invoice.status === 'PARTIALLY_PAID' ? 'partial' : 'canceled';
  }
  if (['CANCELED', 'FAILED'].includes(invoice.status)) return 'canceled';
  return 'paid_or_unresolved';
}

const WEB_MERCH_REFERENCE = 'HOWZIT-WEB-MERCH';
const DEFAULT_NOTIFICATION_URL = 'https://www.howzitbrewing.com/.netlify/functions/square-webhook';
const DEFAULT_RECIPIENTS = [
  'justin@howzitbrewing.com',
  'grant@howzitbrewing.com'
];

function json(statusCode, body) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

function header(request, name) {
  return request.headers.get(name) || '';
}

function isValidSquareSignature(rawBody, signature, signatureKey, notificationUrl) {
  if (!rawBody || !signature || !signatureKey || !notificationUrl) return false;

  const expected = crypto
    .createHmac('sha256', signatureKey)
    .update(notificationUrl + rawBody)
    .digest('base64');

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function money(moneyObject) {
  const amount = Number(moneyObject && moneyObject.amount);
  if (!Number.isFinite(amount)) return '';
  return '$' + (amount / 100).toFixed(2);
}

function shipmentRecipient(order) {
  const fulfillment = ((order && order.fulfillments) || []).find(function (entry) {
    return entry && entry.type === 'SHIPMENT' && entry.shipment_details;
  });

  return fulfillment && fulfillment.shipment_details
    ? fulfillment.shipment_details.recipient || null
    : null;
}

function formatAddress(address) {
  if (!address) return '';

  return [
    address.address_line_1,
    address.address_line_2,
    address.address_line_3,
    [
      address.locality,
      address.administrative_district_level_1,
      address.postal_code
    ].filter(Boolean).join(', ').replace(', ' + (address.postal_code || ''), ' ' + (address.postal_code || '')),
    address.country
  ].filter(Boolean).join('\n');
}

function lineItemText(line) {
  const quantity = line.quantity || '1';
  const variation = line.variation_name ? ' — ' + line.variation_name : '';
  return quantity + ' × ' + (line.name || 'Item') + variation;
}

function buildEmail(order, payment) {
  const recipient = shipmentRecipient(order);
  const address = recipient && recipient.address ? formatAddress(recipient.address) : '';
  const lines = (order.line_items || []).map(lineItemText);
  const orderId = order.id || payment.order_id || '';
  const shortOrderId = orderId ? orderId.slice(-8) : '';
  const total = money(order.total_money || payment.amount_money);

  const subject = 'WEB ORDER' + (shortOrderId ? ' #' + shortOrderId : '') +
    (total ? ' — ' + total : '');

  const text = [
    'NEW HOWZIT WEB ORDER',
    '',
    lines.join('\n'),
    '',
    total ? 'Total: ' + total : '',
    '',
    recipient && recipient.display_name ? 'Ship to: ' + recipient.display_name : 'Ship to: See Square',
    recipient && recipient.email_address ? 'Email: ' + recipient.email_address : '',
    recipient && recipient.phone_number ? 'Phone: ' + recipient.phone_number : '',
    address,
    '',
    'Square order: ' + orderId,
    'Square payment: ' + (payment.id || '')
  ].filter(Boolean).join('\n');

  const itemsHtml = lines.length
    ? '<ul>' + lines.map(function (line) { return '<li>' + escapeHtml(line) + '</li>'; }).join('') + '</ul>'
    : '<p>See Square for order items.</p>';

  const html = [
    '<div style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#111">',
    '<h1 style="margin:0 0 18px">New Howzit Web Order</h1>',
    itemsHtml,
    total ? '<p style="font-size:20px"><strong>Total: ' + escapeHtml(total) + '</strong></p>' : '',
    '<hr>',
    '<h2>Ship to</h2>',
    recipient && recipient.display_name ? '<p><strong>' + escapeHtml(recipient.display_name) + '</strong></p>' : '<p><strong>See Square</strong></p>',
    recipient && recipient.email_address ? '<p>Email: ' + escapeHtml(recipient.email_address) + '</p>' : '',
    recipient && recipient.phone_number ? '<p>Phone: ' + escapeHtml(recipient.phone_number) + '</p>' : '',
    address ? '<p style="white-space:pre-line">' + escapeHtml(address) + '</p>' : '',
    '<hr>',
    '<p><strong>Square order:</strong> ' + escapeHtml(orderId) + '<br>',
    '<strong>Square payment:</strong> ' + escapeHtml(payment.id || '') + '</p>',
    '</div>'
  ].join('');

  return { subject, text, html };
}

async function sendEmail(email, paymentId) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY is not configured');

  const from = process.env.MERCH_ALERT_FROM_EMAIL ||
    'Howzit Web Orders <orders@notify.howzitbrewing.com>';

  const recipients = String(process.env.MERCH_ALERT_TO_EMAILS || DEFAULT_RECIPIENTS.join(','))
    .split(',')
    .map(function (value) { return value.trim(); })
    .filter(Boolean);

  if (!recipients.length) throw new Error('No merch alert recipients configured');

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + apiKey,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'square-web-order/' + paymentId
    },
    body: JSON.stringify({
      from,
      to: recipients,
      subject: email.subject,
      html: email.html,
      text: email.text
    })
  });

  const data = await response.json().catch(function () { return {}; });

  if (!response.ok) {
    const error = new Error('Resend API ' + response.status);
    error.details = data;
    throw error;
  }

  return data;
}

export default async function (req) {
  if (req.method !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }

  const rawBody = await req.text();
  const signature = header(req, 'x-square-hmacsha256-signature');
  const signatureKey = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  const notificationUrl = process.env.SQUARE_WEBHOOK_NOTIFICATION_URL ||
    DEFAULT_NOTIFICATION_URL;

  const signatureKeys = [signatureKey].filter(Boolean);
  if (!signatureKeys.some(function (key) { return isValidSquareSignature(rawBody, signature, key, notificationUrl); })) {
    return json(401, { error: 'Invalid Square signature' });
  }

  let webhook;
  try {
    webhook = JSON.parse(rawBody);
  } catch (error) {
    return json(400, { error: 'Invalid JSON' });
  }


  if (webhook.type === 'invoice.payment_made' || webhook.type === 'invoice.scheduled_charge_failed') {
    const invoice = webhook.data && webhook.data.object && webhook.data.object.invoice;
    if (!invoice || !invoice.id) return json(200, { ignored: true, reason: 'Invoice event has no invoice ID' });
    try {
      const store = getStore({ name: 'howzit-mug-club', consistency: 'strong' });
      const listing = await store.list({ prefix: 'member/' });
      let matchedKey = null, member = null;
      for (const entry of listing.blobs || []) {
        const raw = await store.get(entry.key);
        if (!raw) continue;
        const candidate = JSON.parse(raw);
        if (candidate.invoiceId === invoice.id) { matchedKey = entry.key; member = candidate; break; }
      }
      if (!member) return json(200, { ignored: true, reason: 'Invoice is not a Howzit Mug Club invoice' });
      if (webhook.type === 'invoice.payment_made') {
        const request = (invoice.payment_requests || [])[0] || {};
        const requested = Number(request.computed_amount_money && request.computed_amount_money.amount || 0);
        const completed = Number(request.total_completed_amount_money && request.total_completed_amount_money.amount || 0);
        if (invoice.status === 'PAID' || (requested > 0 && completed >= requested)) {
          if (!member.invoicePaidAlertSent) {
            await notifyMugClubOwner('Howzit Mug Club balance paid', [
              member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
              '2027 balance payment completed: $' + (member.invoiceAmountCents / 100).toFixed(2),
              'Square invoice: ' + invoice.id, 'Square order: ' + (invoice.order_id || member.invoiceOrderId || '')
            ].join('\n'), 'mug-club-invoice-paid-' + invoice.id);
            member.invoicePaidAlertSent = true;
          }
          member.status = 'complete'; member.invoiceStatus = invoice.status || 'PAID';
          member.invoicePaidAt = member.invoicePaidAt || new Date().toISOString();
          await store.set(matchedKey, JSON.stringify(member));
          return json(200, { ok: true, mugClub: true, invoicePaid: true });
        }
        member.status = 'invoice_partially_paid'; member.invoiceStatus = invoice.status || 'PARTIALLY_PAID';
        member.invoicePartialPaymentUpdatedAt = new Date().toISOString();
        await store.set(matchedKey, JSON.stringify(member));
        await notifyMugClubOwner('Howzit Mug Club invoice partially paid', [
          member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
          'The Mug Club invoice has only been partially paid.',
          'Completed: $' + (completed / 100).toFixed(2), 'Invoice total: $' + (requested / 100).toFixed(2),
          'Square invoice: ' + invoice.id, 'Please review in Square.'
        ].join('\n'), 'mug-club-invoice-partial-' + invoice.id + '-' + completed);
        return json(200, { ok: true, mugClub: true, invoicePartiallyPaid: true });
      }
      if (member.status !== 'complete') {
        member.status = 'invoice_charge_failed'; member.invoiceStatus = invoice.status || 'UNPAID';
        member.invoiceChargeFailedAt = member.invoiceChargeFailedAt || new Date().toISOString();
        if (!member.invoiceChargeFailureAlertSent) {
          await notifyMugClubOwner('Howzit Mug Club automatic balance charge failed', [
            member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
            'Square could not automatically collect the $518.32 Mug Club balance.',
            'Square has disabled automatic collection for this invoice and emailed the customer a payment link.',
            'No automatic retry will be attempted by Howzit.', 'Square invoice: ' + invoice.id,
            'Please review the invoice and contact the member.'
          ].join('\n'), 'mug-club-invoice-failed-' + invoice.id);
          member.invoiceChargeFailureAlertSent = true;
        }
        await store.set(matchedKey, JSON.stringify(member));
      }
      return json(200, { ok: true, mugClub: true, invoiceChargeFailed: true });
    } catch (error) {
      console.error('Mug Club invoice webhook processing failed', { eventId: webhook.event_id || null,
        invoiceId: invoice.id, message: error.message });
      return json(500, { error: 'Mug Club invoice webhook processing failed' });
    }
  }

  if (webhook.type !== 'payment.updated') {
    return json(200, { ignored: true });
  }

  const payment = webhook &&
    webhook.data &&
    webhook.data.object &&
    webhook.data.object.payment;

  if (!payment || payment.status !== 'COMPLETED') {
    return json(200, { ignored: true });
  }

  const mugClubPrefix = 'HOWZIT-MUG-CLUB-2027:';
  if (String(payment.note || '').startsWith(mugClubPrefix)) {
    const token = process.env.SQUARE_ACCESS_TOKEN;
    if (!token) return json(500, { error: 'Square access token is not configured' });
    const signupId = String(payment.note).slice(mugClubPrefix.length).trim();
    if (!/^[0-9a-f-]{36}$/i.test(signupId)) {
      return json(200, { ignored: true, reason: 'Invalid Mug Club signup reference' });
    }

    // A full refund of the $5 deposit is the cancellation signal. Reverse the
    // membership side effects too, so a refunded test signup cannot retain a
    // slot or a card that the January charge function could use.
    const refundedCents = Number(payment.refunded_money && payment.refunded_money.amount || 0);
    const paidCents = Number(payment.amount_money && payment.amount_money.amount || 0);
    if (refundedCents >= 500 && paidCents === 500) {
      try {
        const store = getStore({ name: 'howzit-mug-club', consistency: 'strong' });
        const memberKey = 'member/' + signupId;
        const raw = await store.get(memberKey);
        if (!raw) return json(200, { ignored: true, reason: 'Mug Club signup record not found' });
        const member = JSON.parse(raw);

        // Only reverse an enrolled-but-not-yet-charged member. Never undo a
        // completed annual membership as a side effect of refunding its deposit.
        if (member.status === 'refunded') return json(200, { ok: true, alreadyProcessed: true });
        if (!['paid', 'invoice_setup_failed', 'invoice_scheduled', 'invoice_charge_failed', 'invoice_partially_paid'].includes(member.status) || member.annualChargePaymentId) {
          return json(200, { ignored: true, reason: 'Refund received; no active uncharged membership to reverse' });
        }

        if (member.invoiceId) {
          const invoiceCancellation = await cancelMugClubInvoice(member.invoiceId, token);
          if (invoiceCancellation !== 'canceled') {
            member.status = 'refund_needs_review';
            member.refundReviewReason = 'The balance invoice was partially or fully paid before the deposit refund was processed.';
            member.refundReviewAt = new Date().toISOString();
            await store.set(memberKey, JSON.stringify(member));
            await notifyMugClubOwner('Howzit Mug Club refund needs review', [
              member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
              'The $5 deposit was refunded, but the balance invoice was already partially or fully paid.',
              'The balance invoice was canceled if it was still cancellable. Review any balance payment/refund manually.',
              'Square invoice: ' + member.invoiceId
            ].join('\n'), 'mug-club-refund-review-' + signupId);
            return json(200, { ok: true, mugClub: true, refundNeedsReview: true });
          }
        }

        if (member.cardId) {
          await mugClubSquare('/v2/cards/' + encodeURIComponent(member.cardId) + '/disable', token, {
            method: 'POST',
            body: JSON.stringify({})
          });
        }

        if (member.slot) {
          const slotKey = 'slot/' + String(member.slot).padStart(2, '0');
          const slotOwner = await store.get(slotKey);
          if (slotOwner === signupId) await store.delete(slotKey);
        }

        member.status = 'refunded';
        member.cardId = null;
        member.cardLast4 = null;
        member.cardBrand = null;
        member.refundedAt = new Date().toISOString();
        member.updatedAt = member.refundedAt;
        await store.set(memberKey, JSON.stringify(member));
        console.log('Mug Club refunded signup fully reversed', { signupId, paymentId: payment.id });
        return json(200, { ok: true, mugClub: true, refunded: true, membershipReversed: true });
      } catch (error) {
        console.error('Mug Club refund cleanup failed', { signupId, paymentId: payment.id, message: error.message, errors: error.errors || [] });
        return json(500, { error: 'Mug Club refund cleanup failed; Square will retry the webhook' });
      }
    }

    if (refundedCents > 0) {
      return json(200, { ignored: true, reason: 'Partial refund does not cancel Mug Club membership' });
    }

    if (Number(payment.amount_money && payment.amount_money.amount) !== 500 ||
        payment.source_type !== 'CARD' || !payment.card_details || payment.card_details.entry_method === 'ON_FILE') {
      // The customer paid something for this signup, but not a $5 card deposit
      // that can be saved for January 1. Never drop it silently: flag the signup
      // and email Howzit so someone can follow up or refund.
      try {
        const store = getStore({ name: 'howzit-mug-club', consistency: 'strong' });
        const memberKey = 'member/' + signupId;
        const raw = await store.get(memberKey);
        if (!raw) {
          console.error('Mug Club payment has no signup record', { signupId, paymentId: payment.id });
          return json(200, { ignored: true, reason: 'Mug Club signup record not found' });
        }
        const member = JSON.parse(raw);
        if (!['pending_payment', 'checkout_creation_failed'].includes(member.status)) {
          return json(200, { ok: true, alreadyProcessed: true });
        }
        const paidAmount = Number(payment.amount_money && payment.amount_money.amount || 0);
        const reason = 'Payment was ' + money(payment.amount_money) + ' by ' + (payment.source_type || 'unknown method') +
          (payment.card_details && payment.card_details.entry_method ? ' (' + payment.card_details.entry_method + ')' : '') +
          '; expected a $5.00 card deposit that Square can save.';
        member.status = 'payment_needs_review';
        member.depositPaymentId = payment.id;
        member.paymentReviewReason = reason;
        member.updatedAt = new Date().toISOString();
        await store.set(memberKey, JSON.stringify(member));
        await notifyMugClubOwner('Howzit Mug Club payment needs review', [
          member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
          reason,
          'No membership spot was reserved, no card was saved and no January 1 invoice was created.',
          'Square payment: ' + payment.id + (paidAmount ? '' : ' (zero amount)'),
          'Please contact the customer, then refund or finish the signup by hand in Square.'
        ].join('\n'), 'mug-club-payment-review-' + payment.id);
        console.error('Mug Club payment needs review', { signupId, paymentId: payment.id, reason });
        return json(200, { ok: true, mugClub: true, paymentNeedsReview: true });
      } catch (error) {
        console.error('Mug Club payment review flagging failed', { signupId, paymentId: payment.id, message: error.message });
        return json(500, { error: 'Mug Club payment review flagging failed; Square will retry the webhook' });
      }
    }
    try {
      const store = getStore({ name: 'howzit-mug-club', consistency: 'strong' });
      const memberKey = 'member/' + signupId;
      const raw = await store.get(memberKey);
      if (!raw) return json(200, { ignored: true, reason: 'Mug Club signup record not found' });
      const member = JSON.parse(raw);
      if (['complete', 'card_save_failed', 'sold_out', 'refunded', 'invoice_scheduled', 'invoice_charge_failed', 'invoice_partially_paid'].includes(member.status)) {
        return json(200, { ok: true, alreadyProcessed: true });
      }
      if (!member.customerId) throw new Error('Mug Club customer profile is missing');

      // Square sometimes delivers the same payment twice at the same moment.
      // Only one delivery may process a signup at a time; a second one gets a
      // non-2xx reply so Square retries it later, after the first has finished.
      const lockKey = 'lock/' + signupId;
      const lockTaken = await store.set(lockKey, String(Date.now()), { onlyIfNew: true });
      if (!lockTaken.modified) {
        const lockedAt = Number(await store.get(lockKey)) || 0;
        if (Date.now() - lockedAt < 120000) {
          console.log('Mug Club payment already being processed by another delivery', { signupId, paymentId: payment.id });
          return json(409, { retryLater: true, reason: 'This payment is already being processed' });
        }
        // A stale lock (a run that crashed over two minutes ago): take it over.
        await store.set(lockKey, String(Date.now()));
      }
      if (member.cardId && ['paid', 'invoice_setup_failed'].includes(member.status)) {
        try {
          await createMugClubInvoice(member, signupId, token, store, memberKey);
          return json(200, { ok: true, mugClub: true, slot: member.slot, invoiceScheduled: true });
        } catch (invoiceError) {
          const recovered = await recoverPublishedInvoice(store, memberKey, token).catch(function () { return null; });
          if (recovered) {
            console.log('Mug Club invoice was already scheduled by a duplicate webhook run', { signupId, invoiceId: recovered.invoiceId });
            return json(200, { ok: true, mugClub: true, slot: recovered.slot, invoiceScheduled: true });
          }
          console.error('Mug Club invoice setup failed', { signupId, message: invoiceError.message, errors: invoiceError.errors || [] });
          member.status = 'invoice_setup_failed'; member.invoiceSetupError = invoiceError.message;
          member.invoiceSetupErrorAt = new Date().toISOString();
          await store.set(memberKey, JSON.stringify(member));
          if (!member.invoiceSetupAlertSent) {
            await notifyMugClubOwner('Howzit Mug Club invoice setup needs attention', [
              member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
              'The $5 deposit was paid and the card was saved, but Square could not finish scheduling the $518.32 balance invoice.',
              'Error: ' + invoiceError.message,
              'The webhook will be retried by Square; do not manually charge the member until the invoice status is checked.'
            ].join('\n'), 'mug-club-invoice-setup-' + signupId);
            member.invoiceSetupAlertSent = true; await store.set(memberKey, JSON.stringify(member));
          }
          return json(500, { error: 'Mug Club invoice setup failed; webhook retry requested.' });
        }
      }

      let reservedSlot = null;
      // Invite-list members (private invite link) are outside the 15 public
      // spots: they never reserve a slot and are never refunded as sold out.
      const invited = member.invited === true;
      // Reuse a spot this signup already holds (a duplicate webhook run may
      // have reserved it a moment ago) so one member never takes two spots.
      const heldSlots = invited ? { blobs: [] } : await store.list({ prefix: 'slot/' });
      for (const entry of heldSlots.blobs || []) {
        if ((await store.get(entry.key)) === signupId) { reservedSlot = entry.key; break; }
      }
      for (let slot = 1; !invited && !reservedSlot && slot <= 15; slot += 1) {
        const slotKey = 'slot/' + String(slot).padStart(2, '0');
        const reservation = await store.set(slotKey, signupId, { onlyIfNew: true });
        if (reservation.modified) { reservedSlot = slotKey; break; }
      }
      if (!reservedSlot && !invited) {
        await mugClubSquare('/v2/refunds', token, {
          method: 'POST',
          body: JSON.stringify({
            idempotency_key: 'mcsoldout-' + signupId.replace(/-/g, ''),
            payment_id: payment.id,
            amount_money: { amount: 500, currency: 'USD' },
            reason: 'Howzit 2027 Mug Club is sold out'
          })
        });
        member.status = 'sold_out';
        member.depositPaymentId = payment.id;
        member.updatedAt = new Date().toISOString();
        await store.set(memberKey, JSON.stringify(member));
        return json(200, { ok: true, refunded: true, reason: 'Mug Club sold out' });
      }

      try {
        const cardResult = await mugClubSquare('/v2/cards', token, {
          method: 'POST',
          body: JSON.stringify({
            idempotency_key: 'mcard-' + signupId.replace(/-/g, ''),
            source_id: payment.id,
            card: {
              customer_id: member.customerId,
              cardholder_name: member.firstName + ' ' + member.lastName,
              billing_address: payment.billing_address || undefined,
              reference_id: 'HOWZIT-MUG-CLUB-2027-' + signupId.slice(0, 8)
            }
          })
        });
        const card = cardResult.card || {};
        if (!card.id) throw new Error('Square did not return a saved card ID');
        member.status = 'paid';
        member.slot = reservedSlot ? Number(reservedSlot.slice(-2)) : null;
        member.cardId = card.id;
        member.cardLast4 = card.last_4 || null;
        member.cardBrand = card.card_brand || null;
        member.depositPaymentId = payment.id;
        member.paidAt = new Date().toISOString();
        member.updatedAt = new Date().toISOString();
        await store.set(memberKey, JSON.stringify(member));
        await createMugClubInvoice(member, signupId, token, store, memberKey);

        const apiKey = process.env.RESEND_API_KEY;
        if (apiKey) {
          // Count claimed spots for the alert. The slot number is only an internal
          // label (lowest free spot first), so it is not shown.
          const claimedNow = ((await store.list({ prefix: 'slot/' })).blobs || []).length;
          const from = process.env.MUG_CLUB_FROM_EMAIL || 'Howzit Mug Club <orders@notify.howzitbrewing.com>';
          const owner = process.env.MUG_CLUB_NOTIFY_EMAIL || 'nitsuj@gmail.com';
          const ownerText = [
            'NEW HOWZIT 2027 MUG CLUB SIGNUP',
            '',
            member.firstName + ' ' + member.lastName + ' <' + member.email + '>',
            invited ? 'Invite list member (not counted in the 15 public spots; ' + claimedNow + ' of 15 public spots claimed)' : 'Spots claimed: ' + claimedNow + ' of 15',
            'Deposit payment: ' + payment.id,
            'Square customer: ' + member.customerId,
            'Card: ' + (card.card_brand || 'Card') + ' ending ' + (card.last_4 || 'unknown')
          ].join('\n');
          const ownerHtml = [
            '<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#222;line-height:1.6">',
            '<h1 style="font-size:22px;line-height:1.2">New Howzit 2027 Mug Club signup</h1>',
            '<p><strong>' + escapeHtml(member.firstName + ' ' + member.lastName) + '</strong><br>' + escapeHtml(member.email) + '</p>',
            (invited ? '<p><strong>Invite list member</strong> (not counted in the 15 public spots)<br>' : '<p><strong>Spots claimed:</strong> ' + claimedNow + ' of 15<br>'),
            '<strong>Deposit payment:</strong> ' + escapeHtml(payment.id) + '<br>',
            '<strong>Square customer:</strong> ' + escapeHtml(member.customerId) + '<br>',
            '<strong>Card:</strong> ' + escapeHtml((card.card_brand || 'Card') + ' ending ' + (card.last_4 || 'unknown')) + '</p>',
            '</div>'
          ].join('');
          await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              from: from,
              to: [owner],
              subject: invited ? 'New Howzit Mug Club 2027 signup (invite list)' : 'New Howzit Mug Club 2027 signup (' + claimedNow + ' of 15 claimed)',
              text: ownerText,
              html: ownerHtml
            })
          });
        }
        return json(200, { ok: true, mugClub: true, slot: member.slot });
      } catch (cardError) {
        if (member.cardId && ['paid', 'invoice_setup_failed', 'invoice_scheduled'].includes(member.status)) {
          if (member.invoicePersisted) {
            console.error('Mug Club invoice was scheduled but a later signup alert step failed', {
              signupId, invoiceId: member.invoiceId, message: cardError.message
            });
            return json(200, { ok: true, mugClub: true, slot: member.slot, invoiceScheduled: true });
          }
          const recovered = await recoverPublishedInvoice(store, memberKey, token).catch(function () { return null; });
          if (recovered) {
            console.log('Mug Club invoice was already scheduled by a duplicate webhook run', { signupId, invoiceId: recovered.invoiceId });
            return json(200, { ok: true, mugClub: true, slot: recovered.slot, invoiceScheduled: true });
          }
          console.error('Mug Club invoice setup failed', { signupId, message: cardError.message, errors: cardError.errors || [] });
          member.status = 'invoice_setup_failed'; member.invoiceSetupError = cardError.message;
          member.invoiceSetupErrorAt = new Date().toISOString();
          await store.set(memberKey, JSON.stringify(member));
          if (!member.invoiceSetupAlertSent) {
            await notifyMugClubOwner('Howzit Mug Club invoice setup needs attention', [
              member.firstName + ' ' + member.lastName + ' (' + member.email + ')',
              'The $5 deposit was paid and the card was saved, but Square could not finish scheduling the $518.32 balance invoice.',
              'Error: ' + cardError.message,
              'The webhook will be retried by Square; do not manually charge the member until the invoice status is checked.'
            ].join('\n'), 'mug-club-invoice-setup-' + signupId);
            member.invoiceSetupAlertSent = true; await store.set(memberKey, JSON.stringify(member));
          }
          return json(500, { error: 'Mug Club invoice setup failed; webhook retry requested.' });
        }
        try {
          await square('/v2/refunds', token, {
            method: 'POST',
            body: JSON.stringify({
              idempotency_key: 'mcrefund-' + signupId.replace(/-/g, ''),
              payment_id: payment.id,
              amount_money: { amount: 500, currency: 'USD' },
              reason: 'Mug Club card could not be saved for the January 1 balance payment'
            })
          });
          if (reservedSlot) await store.delete(reservedSlot);
          member.status = 'card_save_failed';
          member.depositPaymentId = payment.id;
          member.updatedAt = new Date().toISOString();
          await store.set(memberKey, JSON.stringify(member));
          return json(200, { ok: true, refunded: true, reason: 'Card could not be saved' });
        } catch (refundError) {
          console.error('Mug Club refund after card-save failure failed', { signupId, message: refundError.message });
          member.status = 'payment_needs_review';
          member.depositPaymentId = payment.id;
          member.updatedAt = new Date().toISOString();
          await store.set(memberKey, JSON.stringify(member));
          return json(500, { error: 'Mug Club payment needs manual review' });
        }
      }
    } catch (error) {
      console.error('Mug Club payment webhook failed', { signupId, paymentId: payment.id, message: error.message, errors: error.errors || [] });
      return json(500, { error: 'Mug Club payment processing failed' });
    }
  }

  // Refund updates for other payment types are not new orders.
  if (Number(payment.refunded_money && payment.refunded_money.amount || 0) > 0) {
    return json(200, { ignored: true, reason: 'Refunded payment update' });
  }

  if (!String(payment.note || '').startsWith('Howzit website merch:')) {
    return json(200, { ignored: true });
  }

  if (!payment.order_id) {
    return json(200, { ignored: true, reason: 'No Square order ID' });
  }

  const token = process.env.SQUARE_ACCESS_TOKEN;
  if (!token) {
    console.error('square-webhook: SQUARE_ACCESS_TOKEN missing');
    return json(500, { error: 'Square access token is not configured' });
  }

  try {
    const orderResponse = await square(
      '/v2/orders/' + encodeURIComponent(payment.order_id),
      token,
      { method: 'GET' }
    );

    const order = orderResponse.order;

    if (!order || order.reference_id !== WEB_MERCH_REFERENCE) {
      return json(200, { ignored: true, reason: 'Not a web merch order' });
    }

    const email = buildEmail(order, payment);
    const emailResult = await sendEmail(email, payment.id);

    return json(200, {
      ok: true,
      emailId: emailResult && emailResult.id ? emailResult.id : null
    });
  } catch (error) {
    console.error('square-webhook fulfillment email failed', {
      message: error && error.message,
      details: error && error.details ? error.details : null,
      eventId: webhook.event_id || null,
      paymentId: payment.id || null,
      orderId: payment.order_id || null
    });

    return json(500, { error: 'Fulfillment alert failed' });
  }
}
