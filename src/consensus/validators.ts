/**
 * Validator set and voting power.
 *
 * QORVEX has no miners. A fixed, known-at-genesis set of validators takes turns
 * proposing blocks and votes on each one. This is the "permissioned" starting point:
 * simple to reason about, and impossible to silently take over by buying hash power.
 *
 * Membership (who is allowed to validate) is decided by the genesis file in this
 * prototype. Making that open, stake-based and slug-resistant is a later milestone;
 * see docs/CONSENSUS.md for the design and the decentralisation trade-offs.
 *
 * Security comes from the threshold: a block is final only when validators holding
 * more than 2/3 of total power have signed it. With that threshold, two conflicting
 * blocks cannot both be final unless more than 1/3 of power misbehaves, which is the
 * classic BFT safety bound.
 */

import { fromHex } from '../core/bytes.ts';
import { taggedHash } from '../core/hash.ts';
import { ByteWriter } from '../core/bytes.ts';
import { getScheme, isSchemeId, type SchemeId } from '../crypto/signature.ts';
import { isAddress, publicKeyToAddress } from '../crypto/wallet.ts';

export interface ValidatorRecord {
  address: string;
  scheme: SchemeId;
  /** Hex-encoded signature public key. */
  publicKey: string;
  /** Voting weight. Integers only, no fractions. */
  power: number;
}

export interface ValidatorJSON extends ValidatorRecord {}

export class ValidatorSet {
  readonly validators: ValidatorRecord[];
  readonly totalPower: number;
  /** Strictly more than 2/3 of total power. */
  readonly threshold: number;
  private readonly byAddress = new Map<string, ValidatorRecord>();
  private readonly cumulative: number[] = [];
  /** Hash of the validator set, committed to in logs and status output. */
  readonly id: string;

  constructor(validators: ValidatorRecord[]) {
    if (validators.length === 0) throw new Error('validator set cannot be empty');
    this.validators = validators.map((v) => ({ ...v }));
    let total = 0;
    for (const validator of this.validators) {
      if (!isAddress(validator.address)) throw new Error(`invalid validator address "${validator.address}"`);
      if (!isSchemeId(validator.scheme)) throw new Error(`validator ${validator.address} has an unknown scheme`);
      if (!Number.isInteger(validator.power) || validator.power <= 0) {
        throw new Error(`validator ${validator.address} must have a positive integer power`);
      }
      if (this.byAddress.has(validator.address)) throw new Error(`duplicate validator ${validator.address}`);
      const scheme = getScheme(validator.scheme);
      const publicKey = fromHex(validator.publicKey);
      if (publicKey.length !== scheme.publicKeyLength) {
        throw new Error(`validator ${validator.address} public key must be ${scheme.publicKeyLength} bytes`);
      }
      if (publicKeyToAddress(publicKey, scheme) !== validator.address) {
        throw new Error(`validator ${validator.address} public key does not match its address`);
      }
      this.byAddress.set(validator.address, validator);
      total += validator.power;
      this.cumulative.push(total);
    }
    this.totalPower = total;
    this.threshold = Math.floor((total * 2) / 3) + 1;
    this.id = Buffer.from(
      taggedHash(
        'qorvex/validator-set/v1',
        ...this.validators.map((v) =>
          new ByteWriter().str(v.address).u8(getScheme(v.scheme).index).str(v.publicKey).u32(v.power).finish(),
        ),
      ),
    ).toString('hex');
  }

  get size(): number {
    return this.validators.length;
  }

  get(address: string): ValidatorRecord {
    const validator = this.byAddress.get(address);
    if (!validator) throw new Error(`${address} is not a validator`);
    return validator;
  }

  has(address: string): boolean {
    return this.byAddress.has(address);
  }

  powerOf(address: string): number {
    return this.byAddress.get(address)?.power ?? 0;
  }

  /**
   * Deterministic proposer rotation. Every node computes the same answer from
   * (height, round) alone, so no extra communication is needed and a proposer
   * cannot secretly favour itself.
   */
  proposerFor(height: number, round: number): ValidatorRecord {
    const seedBytes = taggedHash(
      'qorvex/proposer/v1',
      new ByteWriter().u64(BigInt(height)).u32(round).finish(),
    );
    let value = 0n;
    for (const byte of seedBytes) value = (value << 8n) | BigInt(byte);
    const target = Number(value % BigInt(this.totalPower));
    for (let i = 0; i < this.validators.length; i++) {
      if (target < (this.cumulative[i] as number)) return this.validators[i] as ValidatorRecord;
    }
    return this.validators[this.validators.length - 1] as ValidatorRecord;
  }

  toJSON(): ValidatorRecord[] {
    return this.validators.map((v) => ({ ...v }));
  }
}
