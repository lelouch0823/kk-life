export async function onRequest(context) {
  // Rewrite /sales and /sales/* requests to SPA root index.html
  const url = new URL(context.request.url);
  return context.env.ASSETS.fetch(new URL('/index.html', url));
}
