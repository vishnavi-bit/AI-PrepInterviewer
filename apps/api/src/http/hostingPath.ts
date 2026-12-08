export function normalizeHostingApiPath(url: string): string {
  const queryIndex = url.indexOf('?');
  const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex);
  if (pathname === '/api' || pathname.startsWith('/api/')) return url;

  const query = queryIndex === -1 ? '' : url.slice(queryIndex);
  return `/api${pathname.startsWith('/') ? '' : '/'}${pathname}${query}`;
}
