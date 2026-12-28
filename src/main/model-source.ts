import { net } from 'electron';
import { Readable } from 'node:stream';
import { followRedirects } from '../shared/update-url';

/**
 * Models come only from Hugging Face: the site itself or its download servers
 * (*.hf.co and *.huggingface.co). Pages made by its users live on hf.space.
 */
export function isTrustedModelUrl(raw: string): boolean {
  try {
    const { protocol, hostname, port, username, password } = new URL(raw);
    return (
      protocol === 'https:' &&
      !port &&
      !username &&
      !password &&
      (hostname === 'huggingface.co' || /\.(hf|huggingface)\.co$/.test(hostname))
    );
  } catch {
    return false;
  }
}

export function assertTrustedModelUrl(raw: string): void {
  if (isTrustedModelUrl(raw)) return;
  const host = URL.canParse(raw) ? new URL(raw).host || raw : raw;
  throw new Error(`la descarga fue desviada a ${host}, que no es Hugging Face`);
}

/** Node's network stack, checking every redirect before following it */
export function fetchModelWithNode(url: string, init: RequestInit): Promise<Response> {
  return followRedirects(url, init, assertTrustedModelUrl);
}

/** Same through Chromium, which honours the system proxy and certificates */
export async function fetchModelWithChromium(url: string, init: RequestInit): Promise<Response> {
  assertTrustedModelUrl(url);
  init.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = net.request({
      url,
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      headers: Object.fromEntries(new Headers(init.headers)),
    });
    const abort = () => {
      reject(init.signal?.reason);
      request.abort();
    };
    init.signal?.addEventListener('abort', abort, { once: true });
    request.on('redirect', (_status, _method, target) => {
      try {
        assertTrustedModelUrl(target);
        request.followRedirect(); // Has to happen inside this event
      } catch (err) {
        reject(err);
        request.abort();
      }
    });
    request.on('response', (message) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(message.headers)) {
        headers.set(name, String(value));
      }
      resolve(
        new Response(Readable.toWeb(message as unknown as Readable) as ReadableStream, {
          status: message.statusCode,
          headers,
        }),
      );
    });
    request.on('error', reject);
    request.on('close', () => init.signal?.removeEventListener('abort', abort));
    request.end();
  });
}
