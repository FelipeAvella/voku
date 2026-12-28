import { createPublicKey, verify } from 'node:crypto';
import trustedKeys from './update-public-keys.json';

/** Keeps a signature made for the update feed from being valid for anything else */
const SIGNING_CONTEXT = 'voku-update-feed-v1\n';

/**
 * latest.json carries the signed text (`signed`) next to its Ed25519 `signature`.
 * The other fields only serve versions older than 0.3.13, so they are ignored here.
 * Returns the content that was signed, or null when no trusted key signed it.
 */
export function openSignedFeed(raw: unknown, keys: readonly string[] = trustedKeys): unknown {
  const { signed, signature } = (raw ?? {}) as Record<string, unknown>;
  if (typeof signed !== 'string' || typeof signature !== 'string') return null;
  const message = Buffer.from(SIGNING_CONTEXT + signed, 'utf8');
  const signatureBytes = Buffer.from(signature, 'base64');
  const trusted = keys.some((key) => {
    try {
      const publicKey = createPublicKey({
        key: Buffer.from(key, 'base64'),
        format: 'der',
        type: 'spki',
      });
      return publicKey.asymmetricKeyType === 'ed25519' && verify(null, message, publicKey, signatureBytes);
    } catch {
      return false;
    }
  });
  if (!trusted) return null;
  try {
    return JSON.parse(signed);
  } catch {
    return null;
  }
}
