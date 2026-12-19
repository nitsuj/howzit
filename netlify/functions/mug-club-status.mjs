import { getStore } from '@netlify/blobs';
function json(statusCode, body) {
  return new Response(JSON.stringify(body), { status: statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
export default async function (req) {
  if (req.method !== 'GET') return json(405, { error: 'Method not allowed' });
  const query = new URL(req.url).searchParams;
  const signupId = String(query.get('signupId') || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(signupId)) return json(400, { error: 'Invalid signup reference.' });
  try {
    const store = getStore({ name: 'howzit-mug-club', consistency: 'strong' });
    const raw = await store.get('member/' + signupId);
    if (!raw) return json(404, { error: 'Signup not found.' });
    const member = JSON.parse(raw);
    const messages = {
      sold_out: 'All 15 Mug Club memberships have been claimed. Your $5 deposit has been refunded.',
      card_save_failed: 'Square could not securely save your card. Your $5 deposit refund has been initiated. Please contact Howzit if you need help.',
      refunded: 'Your deposit was refunded and the signup was not completed.',
      payment_failed: 'The deposit payment did not complete. Please contact Howzit if you need help.',
      payment_needs_review: 'We received your payment, but we need to finish your signup by hand. Please do not pay again. Howzit will contact you shortly.',
      paid: 'Your $5 deposit has been received. We are finishing the Square invoice setup for your January 1 balance payment.',
      invoice_scheduled: 'Your Mug Club signup is confirmed. Your remaining balance is scheduled for automatic payment on January 1, 2027.',
      invoice_setup_failed: 'Your deposit was received, but we are still setting up your membership balance invoice. Howzit will follow up if anything is needed.',
      invoice_charge_failed: 'Your Mug Club balance payment could not be processed automatically. Square has emailed you a secure payment link. Please contact Howzit if you need help.',
      invoice_partially_paid: 'Your Mug Club balance invoice has been partially paid. Please contact Howzit to confirm the remaining amount.',
      refund_needs_review: 'Your deposit refund has been processed, but Howzit needs to review the balance invoice. We will contact you if anything is needed.',
      complete: 'Your 2027 Mug Club membership is paid in full.'
    };
    return json(200, { status: member.status, message: messages[member.status] || null });
  } catch (error) {
    console.error('Mug Club status lookup failed', error);
    return json(503, { error: 'Signup status is temporarily unavailable.' });
  }
}
