/**
 * QORVEX byte utilities.
 *
 * Everything on-chain is encoded with these helpers so that every node produces
 * exactly the same bytes for the same data. If two nodes encoded differently, they
 * would compute different hashes and disagree about the chain, so this file is
 * consensus-critical: change it only with a version bump.
 */

export type Bytes = Uint8Array;

const HEX_RE = /^[0-9a-fA-F]*$/;

export function utf8(text: string): Bytes {
  return new TextEncoder().encode(text);
}

export function toHex(bytes: Bytes): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function fromHex(hex: string): Bytes {
  if (hex.length % 2 !== 0) throw new Error('hex string has an odd length');
  if (!HEX_RE.test(hex)) throw new Error('hex string contains non-hex characters');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function concatBytes(...parts: Bytes[]): Bytes {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function bytesEqual(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

export function randomBytes(length: number): Bytes {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

/** Deterministic big-endian writer. Used for every hash/signature preimage. */
export class ByteWriter {
  private readonly parts: Bytes[] = [];

  u8(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new Error(`u8 out of range: ${value}`);
    this.parts.push(Uint8Array.of(value));
    return this;
  }

  u32(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error(`u32 out of range: ${value}`);
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, value, false);
    this.parts.push(buf);
    return this;
  }

  u64(value: bigint): this {
    if (value < 0n || value > 0xffffffffffffffffn) throw new Error(`u64 out of range: ${value}`);
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, value, false);
    this.parts.push(buf);
    return this;
  }

  /** Length-prefixed raw bytes. The prefix makes concatenation unambiguous. */
  bytes(value: Bytes): this {
    this.u32(value.length);
    this.parts.push(value);
    return this;
  }

  /** Length-prefixed UTF-8 string. */
  str(value: string): this {
    return this.bytes(utf8(value));
  }

  finish(): Bytes {
    return concatBytes(...this.parts);
  }
}

export class ByteReader {
  private offset = 0;
  private readonly view: DataView;

  constructor(private readonly buf: Bytes) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private need(n: number): void {
    if (this.offset + n > this.buf.length) throw new Error('unexpected end of encoded data');
  }

  u8(): number {
    this.need(1);
    return this.buf[this.offset++] as number;
  }

  u32(): number {
    this.need(4);
    const value = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return value;
  }

  u64(): bigint {
    this.need(8);
    const value = this.view.getBigUint64(this.offset, false);
    this.offset += 8;
    return value;
  }

  bytes(): Bytes {
    const length = this.u32();
    this.need(length);
    const out = this.buf.slice(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }

  str(): string {
    return new TextDecoder().decode(this.bytes());
  }

  isDone(): boolean {
    return this.offset === this.buf.length;
  }
}
