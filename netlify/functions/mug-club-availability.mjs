import { getStore } from '@netlify/blobs';

// Must match CAPACITY in mug-club-signup.mjs and the slot loop in square-webhook.mjs.
const CAPACITY = 15;

function json(statusCode, body) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// Public, read-only: how many of the 15 memberships are still open.
// A spot is claimed only after a paid deposit and saved card (see square-webhook.mjs).
export default async function (req) {
  if (req.method !== 'GET') return json(405, { error: 'Method not allowed' });
  try {
    const store = getStore({ name: 'howzit-mug-club', consistency: 'strong' });
    const listing = await store.list({ prefix: 'slot/' });
    const claimed = (listing.blobs || []).length;
    const spotsRemaining = Math.max(0, CAPACITY - claimed);
    return json(200, { capacity: CAPACITY, claimed, spotsRemaining, soldOut: spotsRemaining === 0 });
  } catch (error) {
    console.error('Mug Club availability lookup failed', { message: error.message });
    return json(503, { error: 'Membership availability is temporarily unavailable.' });
  }
}
