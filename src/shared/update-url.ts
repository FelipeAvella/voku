/** Updates run code on this machine, so plain HTTP is only accepted on loopback. */
export function isSecureUpdateUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:') return true;
    return (
      url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

const MAX_REDIRECTS = 10;

/** fetch() that validates every redirect hop, not just the final address. */
export async function fetchSecureUpdate(
  url: string,
  init: Omit<RequestInit, 'redirect'> = {},
): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isSecureUpdateUrl(current)) {
      throw new Error('el servidor de actualizaciones debe usar https en todo el recorrido.');
    }
    const response = await fetch(current, { ...init, redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      return response;
    }
    await response.body?.cancel();
    const next = new URL(location, current).href;
    if (current.startsWith('https:') && !next.startsWith('https:')) {
      throw new Error('el servidor de actualizaciones debe usar https en todo el recorrido.');
    }
    current = next;
  }
  throw new Error('demasiadas redirecciones en el servidor de actualizaciones.');
}
