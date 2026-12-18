async function getStore(event) {
  const blobs = await import('@netlify/blobs');
  blobs.connectLambda(event);
  return blobs.getStore({ name: 'howzit-mug-club', consistency: 'strong' });
}
function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) };
}
exports.handler = async function (event) {
  if (event.httpMethod !== 'GET') return json(405, { error: 'Method not allowed' });
  const query = event.queryStringParameters || {};
  const signupId = String(query.signupId || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(signupId)) return json(400, { error: 'Invalid signup reference.' });
  try {
    const store = await getStore(event);
    const raw = await store.get('member/' + signupId);
    if (!raw) return json(404, { error: 'Signup not found.' });
    const member = JSON.parse(raw);
    const messages = {
      sold_out: 'All 15 Mug Club memberships have been claimed. Your $5 deposit has been refunded.',
      card_save_failed: 'Square could not securely save your card. Your $5 deposit refund has been initiated. Please contact Howzit if you need help.',
      refunded: 'Your deposit was refunded and the signup was not completed.',
      payment_failed: 'The deposit payment did not complete. Please contact Howzit if you need help.'
    };
    return json(200, { status: member.status, message: messages[member.status] || null });
  } catch (error) {
    console.error('Mug Club status lookup failed', error);
    return json(503, { error: 'Signup status is temporarily unavailable.' });
  }
};
