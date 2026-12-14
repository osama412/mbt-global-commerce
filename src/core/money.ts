/**
 * All money is stored and computed as integer cents to avoid floating-point drift.
 * Rates (fees, margins) are stored as basis points (1 bp = 0.01%).
 */
export type Cents = number;
export type BasisPoints = number;

export function assertCents(value: number, label = "amount"): Cents {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${label} must be an integer number of cents`);
  return value;
}

/** Apply a basis-point rate to a cents amount, rounding half away from zero. */
export function applyRate(amount: Cents, rate: BasisPoints): Cents {
  const raw = (amount * rate) / 10_000;
  return Math.sign(raw) * Math.round(Math.abs(raw));
}

export function formatCents(amount: Cents, currency = "USD"): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount / 100);
}

/** Ratio as basis points, rounded. Returns null when the denominator is zero. */
export function ratioBps(numerator: number, denominator: number): BasisPoints | null {
  if (denominator === 0) return null;
  return Math.round((numerator / denominator) * 10_000);
}
