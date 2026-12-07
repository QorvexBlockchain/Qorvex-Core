/**
 * Encrypted, authenticated peer channel: ML-KEM-768 + ChaCha20-Poly1305 + ML-DSA-65.
 *
 * Why this exists
 * ---------------
 * Validators gossip votes. If an attacker can read them, they learn the network
 * topology and timing; if they can modify them, they can try to split the network.
 * TLS would solve today's problems, but its key exchange (ECDHE) is breakable by a
 * future quantum computer, which contradicts QORVEX's first principle. So the peer
 * channel uses a post-quantum KEM instead.
 *
 * The handshake (one round trip, both sides authenticated):
 *   1. Initiator A sends: ephemeral ML-KEM-768 public key, long-term ML-DSA identity
 *      public key, a random nonce, and a signature over all of it.
 *   2. Responder B verifies A's signature, encapsulates a shared secret to A's KEM key,
 *      and replies with the ciphertext, its own identity key and nonce, and a signature
 *      that also covers A's nonce (so a reply cannot be replayed to another session).
 *   3. Both sides derive one 32-byte key per direction from the shared secret plus the
 *      full transcript, then encrypt every frame with ChaCha20-Poly1305.
 *
 * Honest limitations (also in docs/SECURITY.md):
 *  - PQ-only key exchange. A hybrid X25519+ML-KEM exchange (also available in the
 *    library) would additionally protect against a weakness in the newer PQC maths;
 *    that is the recommended upgrade before any public network.
 *  - No forward secrecy across restarts of long-term keys: the KEM key is ephemeral and
 *    discarded, so a stolen long-term identity key alone cannot decrypt old traffic.
 *  - No replay cache or connection rate limiting yet; handshakes are cheap to attempt.
 *  - This protocol has NOT been reviewed by a cryptographer. Do not expose a node to
 *    the public internet expecting it to be secure.
 */

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ByteWriter, concatBytes, fromHex, randomBytes, toHex, utf8, type Bytes } from '../core/bytes.ts';
import { taggedHash } from '../core/hash.ts';
import { getScheme } from '../crypto/signature.ts';
import { publicKeyToAddress, signWithWallet, type Wallet } from '../crypto/wallet.ts';

const HANDSHAKE_TAG = 'qorvex/p2p/handshake/v1';
/**
 * Handshake lines carry two ML-DSA-65 public keys (1952 B each) plus a 3309-byte
 * signature, all hex encoded, so a real hello is ~14 KB. The limit is generous but
 * still bounded, which stops a peer from exhausting memory before authentication.
 */
const MAX_HANDSHAKE_LINE = 131_072;

export interface SessionKeys {
  sendKey: Bytes;
  receiveKey: Bytes;
  peerAddress: string;
}

interface HelloMessage {
  t: 'hello';
  kem: string;
  identity: string;
  scheme: string;
  nonce: string;
  sig: string;
}

interface AckMessage {
  t: 'hello-ack';
  ciphertext: string;
  identity: string;
  scheme: string;
  nonce: string;
  sig: string;
}

function initiatorDigest(kemPublicKey: Bytes, identityPublicKey: Bytes, nonce: Bytes): Bytes {
  return taggedHash(HANDSHAKE_TAG, new ByteWriter().str('hello').bytes(kemPublicKey).bytes(identityPublicKey).bytes(nonce).finish());
}

function responderDigest(ciphertext: Bytes, initiatorNonce: Bytes, responderNonce: Bytes, identityPublicKey: Bytes): Bytes {
  return taggedHash(
    HANDSHAKE_TAG,
    new ByteWriter().str('hello-ack').bytes(ciphertext).bytes(initiatorNonce).bytes(responderNonce).bytes(identityPublicKey).finish(),
  );
}

function deriveKeys(sharedSecret: Bytes, initiatorNonce: Bytes, responderNonce: Bytes, ciphertext: Bytes, kemPublicKey: Bytes, peerAddress: string): SessionKeys {
  const base = taggedHash(HANDSHAKE_TAG, new ByteWriter().str('kdf').bytes(sharedSecret).bytes(initiatorNonce).bytes(responderNonce).bytes(ciphertext).bytes(kemPublicKey).finish());
  const a2b = taggedHash(HANDSHAKE_TAG, new ByteWriter().str('a2b').bytes(base).finish());
  return { sendKey: a2b, receiveKey: taggedHash(HANDSHAKE_TAG, new ByteWriter().str('b2a').bytes(base).finish()), peerAddress };
}

function flipKeys(keys: SessionKeys): SessionKeys {
  return { sendKey: keys.receiveKey, receiveKey: keys.sendKey, peerAddress: keys.peerAddress };
}

export interface InitiatorState {
  kemSecretKey: Bytes;
  kemPublicKey: Bytes;
  nonce: Bytes;
  identity: Wallet;
}

/** Step 1: build the initiator's hello line. */
export function createHello(identity: Wallet): { line: string; state: InitiatorState } {
  const seed = randomBytes(64); // ML-KEM-768 seed size, per the library
  const kem = ml_kem768.keygen(seed);
  const nonce = randomBytes(32);
  const identityPublicKey = fromHex(identity.publicKey);
  const digest = initiatorDigest(kem.publicKey, identityPublicKey, nonce);
  const sig = signWithWallet(identity, digest);
  const message: HelloMessage = {
    t: 'hello',
    kem: toHex(kem.publicKey),
    identity: identity.publicKey,
    scheme: identity.scheme,
    nonce: toHex(nonce),
    sig: toHex(sig),
  };
  return {
    line: JSON.stringify(message),
    state: { kemSecretKey: kem.secretKey, kemPublicKey: kem.publicKey, nonce, identity },
  };
}

/** Step 2 (responder): verify the hello and produce the acknowledgement. */
export function acceptHello(line: string, identity: Wallet): { reply: string; keys: SessionKeys } {
  if (line.length > MAX_HANDSHAKE_LINE) throw new Error('handshake message is too large');
  const message = JSON.parse(line) as HelloMessage;
  if (message.t !== 'hello') throw new Error('expected a hello message');
  const kemPublicKey = fromHex(message.kem);
  const identityPublicKey = fromHex(message.identity);
  const nonce = fromHex(message.nonce);
  if (kemPublicKey.length !== 1184) throw new Error('invalid ML-KEM-768 public key length');
  if (nonce.length !== 32) throw new Error('invalid handshake nonce length');

  const scheme = getScheme(String(message.scheme));
  if (identityPublicKey.length !== scheme.publicKeyLength) throw new Error('invalid identity public key length');
  if (!scheme.verify(fromHex(message.sig), initiatorDigest(kemPublicKey, identityPublicKey, nonce), identityPublicKey)) {
    throw new Error('handshake signature from the initiator is invalid');
  }
  const peerAddress = publicKeyToAddress(identityPublicKey, scheme);

  const encapsulation = ml_kem768.encapsulate(kemPublicKey);
  const responderNonce = randomBytes(32);
  const digest = responderDigest(encapsulation.cipherText, nonce, responderNonce, fromHex(identity.publicKey));
  const sig = signWithWallet(identity, digest);
  const reply: AckMessage = {
    t: 'hello-ack',
    ciphertext: toHex(encapsulation.cipherText),
    identity: identity.publicKey,
    scheme: identity.scheme,
    nonce: toHex(responderNonce),
    sig: toHex(sig),
  };
  const initiated = deriveKeys(encapsulation.sharedSecret, nonce, responderNonce, encapsulation.cipherText, kemPublicKey, peerAddress);
  return { reply: JSON.stringify(reply), keys: flipKeys(initiated) };
}

/** Step 3 (initiator): verify the acknowledgement and derive the same keys. */
export function finishHandshake(line: string, state: InitiatorState): SessionKeys {
  if (line.length > MAX_HANDSHAKE_LINE) throw new Error('handshake message is too large');
  const message = JSON.parse(line) as AckMessage;
  if (message.t !== 'hello-ack') throw new Error('expected a hello-ack message');
  const ciphertext = fromHex(message.ciphertext);
  const responderNonce = fromHex(message.nonce);
  const identityPublicKey = fromHex(message.identity);
  if (ciphertext.length !== 1088) throw new Error('invalid ML-KEM-768 ciphertext length');
  if (responderNonce.length !== 32) throw new Error('invalid handshake nonce length');

  const scheme = getScheme(String(message.scheme));
  if (identityPublicKey.length !== scheme.publicKeyLength) throw new Error('invalid responder identity key length');
  const digest = responderDigest(ciphertext, state.nonce, responderNonce, identityPublicKey);
  if (!scheme.verify(fromHex(message.sig), digest, identityPublicKey)) {
    throw new Error('handshake signature from the responder is invalid');
  }

  const sharedSecret = ml_kem768.decapsulate(ciphertext, state.kemSecretKey);
  const peerAddress = publicKeyToAddress(identityPublicKey, scheme);
  return deriveKeys(sharedSecret, state.nonce, responderNonce, ciphertext, state.kemPublicKey, peerAddress);
}

const FRAME_AAD = utf8('qorvex/p2p/frame/v1');
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export class SecureSession {
  private counter = 0;

  constructor(private readonly keys: SessionKeys) {}

  get peerAddress(): string {
    return this.keys.peerAddress;
  }

  /**
   * Frame layout: [u32 length][12-byte nonce][ciphertext + 16-byte tag].
   * `length` covers the nonce and ciphertext, and is checked again on decrypt.
   */
  encrypt(plaintext: Bytes): Bytes {
    this.counter += 1;
    const nonce = randomBytes(12);
    const ciphertext = chacha20poly1305(this.keys.sendKey, nonce, FRAME_AAD).encrypt(plaintext);
    const header = new ByteWriter().u32(ciphertext.length + nonce.length).finish();
    return concatBytes(header, nonce, ciphertext);
  }

  /** Returns null when a frame fails authentication (tampered, replayed or forged). */
  decrypt(frame: Bytes): Bytes | null {
    try {
      if (frame.length < 4 + 12 + 16) return null;
      const declared = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, false);
      if (declared !== frame.length - 4) return null;
      const nonce = frame.slice(4, 16);
      const ciphertext = frame.slice(16);
      return chacha20poly1305(this.keys.receiveKey, nonce, FRAME_AAD).decrypt(ciphertext);
    } catch {
      return null;
    }
  }
}

/** Splits an arbitrary byte stream into length-prefixed frames. */
export class FrameDecoder {
  private buffer: Bytes = new Uint8Array(0);

  push(chunk: Bytes): Bytes[] {
    this.buffer = concatBytes(this.buffer, chunk);
    const frames: Bytes[] = [];
    while (this.buffer.length >= 4) {
      const length = new DataView(this.buffer.buffer, this.buffer.byteOffset, 4).getUint32(0, false);
      if (length > MAX_FRAME_BYTES) throw new Error(`frame of ${length} bytes exceeds the ${MAX_FRAME_BYTES}-byte limit`);
      if (this.buffer.length < 4 + length) break;
      // Hand over the whole frame (length prefix included) so decrypt can re-check it.
      frames.push(this.buffer.slice(0, 4 + length));
      this.buffer = this.buffer.slice(4 + length);
    }
    return frames;
  }
}

/** Splits a byte stream into newline-terminated text lines (used for the handshake). */
export class LineDecoder {
  private buffer = '';

  push(chunk: Bytes): string[] {
    this.buffer += new TextDecoder().decode(chunk);
    if (this.buffer.length > MAX_HANDSHAKE_LINE) throw new Error('handshake stream is too large');
    const lines: string[] = [];
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      lines.push(this.buffer.slice(0, index));
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
    }
    return lines;
  }
}
