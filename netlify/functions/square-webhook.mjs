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
    const error = new Error('Square API ' + response.status);
    error.status = response.status;
    error.errors = data.errors || [];
    throw error;
  }
  return data;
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
        if (member.status !== 'paid' || member.annualChargePaymentId) {
          return json(200, { ignored: true, reason: 'Refund received; no active uncharged membership to reverse' });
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
      return json(200, { ignored: true, reason: 'Not an eligible Mug Club card deposit' });
    }
    try {
      const store = getStore({ name: 'howzit-mug-club', consistency: 'strong' });
      const memberKey = 'member/' + signupId;
      const raw = await store.get(memberKey);
      if (!raw) return json(200, { ignored: true, reason: 'Mug Club signup record not found' });
      const member = JSON.parse(raw);
      if (['paid', 'complete', 'card_save_failed', 'sold_out', 'refunded'].includes(member.status)) return json(200, { ok: true, alreadyProcessed: true });
      if (!member.customerId) throw new Error('Mug Club customer profile is missing');

      let reservedSlot = null;
      for (let slot = 1; slot <= 15; slot += 1) {
        const slotKey = 'slot/' + String(slot).padStart(2, '0');
        const reservation = await store.set(slotKey, signupId, { onlyIfNew: true });
        if (reservation.modified) { reservedSlot = slotKey; break; }
      }
      if (!reservedSlot) {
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
        member.slot = Number(reservedSlot.slice(-2));
        member.cardId = card.id;
        member.cardLast4 = card.last_4 || null;
        member.cardBrand = card.card_brand || null;
        member.depositPaymentId = payment.id;
        member.paidAt = new Date().toISOString();
        member.updatedAt = new Date().toISOString();
        await store.set(memberKey, JSON.stringify(member));

        const apiKey = process.env.RESEND_API_KEY;
        if (apiKey) {
          const from = process.env.MUG_CLUB_FROM_EMAIL || 'Howzit Mug Club <orders@notify.howzitbrewing.com>';
          const owner = process.env.MUG_CLUB_NOTIFY_EMAIL || 'nitsuj@gmail.com';
          const memberText = [
            'Aloha ' + member.firstName + ',',
            '',
            'Your $5 Howzit 2027 Mug Club deposit has been received. You have secured place ' + member.slot + ' of 15.',
            '',
            'The remaining $495 plus applicable taxes will be charged one time to your saved card on January 1, 2027. There is no automatic renewal.',
            '',
            'Mahalo,',
            'Howzit Brewing'
          ].join('\\n');
          const memberHtml = [
            '<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#222;line-height:1.6">',
            '<h1 style="font-size:24px;line-height:1.2;margin:0 0 24px">You’re in. 🤙</h1>',
            '<p>Aloha ' + escapeHtml(member.firstName) + ',</p>',
            '<p>Your <strong>$5 Howzit 2027 Mug Club deposit</strong> has been received. You have secured <strong>place ' + member.slot + ' of 15</strong>.</p>',
            '<p>The remaining <strong>$495 plus applicable taxes</strong> will be charged one time to your saved card on <strong>January 1, 2027</strong>. There is no automatic renewal.</p>',
            '<p style="margin-top:28px">Mahalo,<br>Howzit Brewing</p>',
            '</div>'
          ].join('');
          const ownerText = [
            'NEW HOWZIT 2027 MUG CLUB SIGNUP',
            '',
            member.firstName + ' ' + member.lastName + ' <' + member.email + '>',
            'Place: ' + member.slot + ' of 15',
            'Deposit payment: ' + payment.id,
            'Square customer: ' + member.customerId,
            'Card: ' + (card.card_brand || 'Card') + ' ending ' + (card.last_4 || 'unknown')
          ].join('\\n');
          const ownerHtml = [
            '<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;color:#222;line-height:1.6">',
            '<h1 style="font-size:22px;line-height:1.2">New Howzit 2027 Mug Club signup</h1>',
            '<p><strong>' + escapeHtml(member.firstName + ' ' + member.lastName) + '</strong><br>' + escapeHtml(member.email) + '</p>',
            '<p><strong>Membership:</strong> ' + member.slot + ' of 15<br>',
            '<strong>Deposit payment:</strong> ' + escapeHtml(payment.id) + '<br>',
            '<strong>Square customer:</strong> ' + escapeHtml(member.customerId) + '<br>',
            '<strong>Card:</strong> ' + escapeHtml((card.card_brand || 'Card') + ' ending ' + (card.last_4 || 'unknown')) + '</p>',
            '</div>'
          ].join('');
          const messages = [
            {
              to: [member.email],
              subject: 'You’re in — Howzit 2027 Mug Club',
              text: memberText,
              html: memberHtml
            },
            {
              to: [owner],
              subject: 'New Howzit Mug Club 2027 signup (' + member.slot + ' of 15)',
              text: ownerText,
              html: ownerHtml
            }
          ];
          await Promise.all(messages.map(function (message) {
            return fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
              body: JSON.stringify(Object.assign({ from: from }, message))
            });
          }));
        }
        return json(200, { ok: true, mugClub: true, slot: member.slot });
      } catch (cardError) {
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
          await store.delete(reservedSlot);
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
