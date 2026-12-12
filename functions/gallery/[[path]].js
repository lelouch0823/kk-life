export async function onRequest(context) {
  // Rewrite /gallery/* requests to SPA root index.html
  const url = new URL(context.request.url);
  return context.env.ASSETS.fetch(new URL('/index.html', url));
}
