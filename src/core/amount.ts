/**
 * Amount handling.
 *
 * On-chain amounts are ALWAYS whole integers ("base units"). Floating point money is
 * a classic source of catastrophic bugs, so it never touches the ledger: users type
 * "1.5", and that is converted to the integer 1500000 exactly.
 *
 * 1 QVX = 1_000_000 base units (6 decimals). Like satoshis, but with 6 decimals.
 */

export const DECIMALS = 6;
export const UNITS_PER_QVX = 1_000_000n;
/** Hard cap on any single amount or balance: keeps every value inside an unsigned 64-bit integer. */
export const MAX_AMOUNT = 0xffffffffffffffffn;

export function parseQvx(text: string): bigint {
  const trimmed = text.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
    throw new Error(`invalid amount "${text}": use a positive number with at most ${DECIMALS} decimals`);
  }
  const [whole, fraction = ''] = trimmed.split('.') as [string, string?];
  const units = BigInt(whole) * UNITS_PER_QVX + BigInt(fraction.padEnd(DECIMALS, '0'));
  if (units <= 0n) throw new Error('amount must be greater than zero');
  return units;
}

export function formatQvx(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / UNITS_PER_QVX;
  const fraction = (abs % UNITS_PER_QVX).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
  const body = fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
  return negative ? `-${body}` : body;
}

export function parseUnits(text: string): bigint {
  if (!/^\d+$/.test(text)) throw new Error(`invalid base unit amount "${text}"`);
  const value = BigInt(text);
  if (value > MAX_AMOUNT) throw new Error('amount exceeds the maximum u64 value');
  return value;
}
