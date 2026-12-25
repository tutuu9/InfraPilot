import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign, verify } from 'node:crypto';

/** Mirrors `crates/protocol/src/signing.rs`; both sides are tested on `fixtures/signature.json`. */

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function privateKeyFromSeed(seed: Buffer): KeyObject {
  if (seed.length !== 32) throw new Error('an Ed25519 seed is 32 bytes');
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

export function publicKeyFromBase64(value: string): KeyObject {
  const raw = Buffer.from(value, 'base64');
  if (raw.length !== 32) throw new Error('an Ed25519 public key is 32 bytes');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

export function publicKeyBase64(privateKey: KeyObject): string {
  const der = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return der.subarray(SPKI_PREFIX.length).toString('base64');
}

export interface SignedRequest {
  method: string;
  /** Path including the query string. */
  path: string;
  agentId: string;
  timestamp: number;
  nonce: string;
  /** Bytes exactly as sent. */
  body: Buffer;
}

export function requestCanonical(request: SignedRequest): string {
  const bodyHash = createHash('sha256').update(request.body).digest('hex');
  return [
    'infrapilot-v1',
    request.method,
    request.path,
    request.agentId,
    request.timestamp,
    request.nonce,
    bodyHash,
  ].join('\n');
}

export function commandCanonical(agentId: string, payload: string): string {
  return `infrapilot-cmd-v1\n${agentId}\n${payload}`;
}

export function signMessage(message: string, key: KeyObject): string {
  return sign(null, Buffer.from(message), key).toString('base64');
}

export function verifyMessage(message: string, signature: string, key: KeyObject): boolean {
  const raw = Buffer.from(signature, 'base64');
  return raw.length === 64 && verify(null, Buffer.from(message), key, raw);
}
