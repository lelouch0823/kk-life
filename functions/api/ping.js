const PING_SECURITY_HEADERS = {
  'Content-Type': 'text/plain;charset=UTF-8',
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

export function onRequest(context) {
  const method = String(context?.request?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        ...PING_SECURITY_HEADERS,
        Allow: 'GET, HEAD',
      },
    });
  }
  return new Response(method === 'HEAD' ? null : 'Pong', {
    status: 200,
    headers: PING_SECURITY_HEADERS,
  });
}
