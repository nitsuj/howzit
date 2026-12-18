async function getStore() {
  const blobs = await import('@netlify/blobs');
  return blobs.getStore({ name: 'howzit-mug-club', consistency: 'strong' });
}

exports.handler = async function () {
  const applicationId = String(process.env.SQUARE_APPLICATION_ID || '').trim();
  const locationId = String(process.env.SQUARE_LOCATION_ID || '').trim();
  if (!applicationId || !locationId) {
    return {
      statusCode: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: JSON.stringify({ error: 'Square payment configuration is incomplete' })
    };
  }
  try {
    const store = await getStore();
    const listing = await store.list({ prefix: 'slot/' });
    const sold = (listing.blobs || []).length;
    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': 'https://www.howzitbrewing.com'
      },
      body: JSON.stringify({
        applicationId,
        locationId,
        environment: String(process.env.SQUARE_ENVIRONMENT || 'production').toLowerCase(),
        capacity: 15,
        sold,
        spotsRemaining: Math.max(0, 15 - sold),
        soldOut: sold >= 15
      })
    };
  } catch (error) {
    console.error('Mug Club capacity lookup failed', error);
    return {
      statusCode: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: JSON.stringify({ error: 'Signup availability is temporarily unavailable.' })
    };
  }
};
