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
      environment: String(process.env.SQUARE_ENVIRONMENT || 'production').toLowerCase()
    })
  };
};