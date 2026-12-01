// Only this application's paths move; other H3 services keep their existing origin.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/gym' && !url.pathname.startsWith('/gym/')) return fetch(request);
    // Preserve URL, Host, method, body and credentials. Never follow origin redirects.
    // Origin Cache-Control remains authoritative, including no-store on business APIs.
    return fetch(request, {
      redirect: 'manual',
      cf: { resolveOverride: 'opengym-origin.lin0.org' },
    });
  },
};

