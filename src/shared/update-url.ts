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

/** fetch() that runs `assertAllowed` on every address, redirects included, before contacting it. */
export async function followRedirects(
  url: string,
  init: Omit<RequestInit, 'redirect'>,
  assertAllowed: (url: string) => void,
): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertAllowed(current);
    const response = await fetch(current, { ...init, redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      return response;
    }
    await response.body?.cancel();
    current = new URL(location, current).href;
  }
  throw new Error('demasiadas redirecciones en el servidor.');
}

export async function fetchSecureUpdate(
  url: string,
  init: Omit<RequestInit, 'redirect'> = {},
): Promise<Response> {
  let sawHttps = false;
  return followRedirects(url, init, (hop) => {
    // Loopback over http is fine to start from, never to end up at from an https server
    if (!isSecureUpdateUrl(hop) || (sawHttps && !hop.startsWith('https:'))) {
      throw new Error('el servidor de actualizaciones debe usar https en todo el recorrido.');
    }
    sawHttps = hop.startsWith('https:');
  });
}
