import { applyRate, ratioBps, type BasisPoints, type Cents } from "./money.js";
import type { Channel, Product } from "./product.js";

export interface UnitEconomics {
  channel: Channel;
  sellingPriceCents: Cents;
  landedCostCents: Cents;
  marketplaceFeesCents: Cents;
  shippingCostCents: Cents;
  totalCostCents: Cents;
  netProfitCents: Cents;
  /** Net profit / selling price, in basis points. null when price is 0. */
  marginBps: BasisPoints | null;
  /** Net profit / landed cost, in basis points. null when landed cost is 0. */
  roiBps: BasisPoints | null;
}

type PricingInput = Pick<Product, "sellingPriceCents" | "landedCostCents" | "shippingCostCents" | "channelFees">;

function feeFor(product: PricingInput, channel: Channel) {
  const fee = product.channelFees.find((f) => f.channel === channel);
  if (!fee) throw new Error(`No fee schedule configured for channel "${channel}"`);
  return fee;
}

export function marketplaceFees(priceCents: Cents, feeRateBps: BasisPoints, fixedFeeCents: Cents): Cents {
  return applyRate(priceCents, feeRateBps) + fixedFeeCents;
}

export function unitEconomics(product: PricingInput, channel: Channel): UnitEconomics {
  const fee = feeFor(product, channel);
  const fees = marketplaceFees(product.sellingPriceCents, fee.feeRateBps, fee.fixedFeeCents);
  const total = product.landedCostCents + fees + product.shippingCostCents;
  const net = product.sellingPriceCents - total;
  return {
    channel,
    sellingPriceCents: product.sellingPriceCents,
    landedCostCents: product.landedCostCents,
    marketplaceFeesCents: fees,
    shippingCostCents: product.shippingCostCents,
    totalCostCents: total,
    netProfitCents: net,
    marginBps: ratioBps(net, product.sellingPriceCents),
    roiBps: ratioBps(net, product.landedCostCents),
  };
}

/**
 * Lowest price (in cents) that achieves at least `targetMarginBps` net margin on a channel.
 * price = (landed + shipping + fixedFee) / (1 - feeRate - targetMargin), rounded up.
 */
export function minimumPriceForMargin(
  product: Omit<PricingInput, "sellingPriceCents">,
  channel: Channel,
  targetMarginBps: BasisPoints,
): Cents {
  const fee = feeFor({ ...product, sellingPriceCents: 0 }, channel);
  const denominatorBps = 10_000 - fee.feeRateBps - targetMarginBps;
  if (denominatorBps <= 0) throw new RangeError("Fee rate plus target margin must be below 100%");
  const fixed = product.landedCostCents + product.shippingCostCents + fee.fixedFeeCents;
  let price = Math.ceil((fixed * 10_000) / denominatorBps);
    const holds = (p: Cents) => {
    const econ = unitEconomics({ ...product, sellingPriceCents: p }, channel);
    return econ.marginBps !== null && econ.netProfitCents * 10_000 >= targetMarginBps * p;
  };
  // The closed-form result can be off by a cent either way because fees round to whole cents.
  while (!holds(price)) price += 1;
  while (price > 0 && holds(price - 1)) price -= 1;
  return price;
}

export function breakEvenPrice(product: Omit<PricingInput, "sellingPriceCents">, channel: Channel): Cents {
  return minimumPriceForMargin(product, channel, 0);
}

export interface SaleLine {
  channel: Channel;
  quantity: number;
  unitPriceCents: Cents;
  unitLandedCostCents: Cents;
  feesCents: Cents;
  shippingCostCents: Cents;
  refundedCents?: Cents;
}

export interface ProfitReport {
  orders: number;
  units: number;
  revenueCents: Cents;
  refundsCents: Cents;
  cogsCents: Cents;
  feesCents: Cents;
  shippingCents: Cents;
  netProfitCents: Cents;
  marginBps: BasisPoints | null;
  byChannel: Partial<Record<Channel, { revenueCents: Cents; netProfitCents: Cents; units: number }>>;
}

/** Aggregate realised profit for a set of sale lines (one array entry per order line). */
export function profitReport(lines: SaleLine[], orderCount: number): ProfitReport {
  const r: ProfitReport = {
    orders: orderCount, units: 0, revenueCents: 0, refundsCents: 0, cogsCents: 0,
    feesCents: 0, shippingCents: 0, netProfitCents: 0, marginBps: null, byChannel: {},
  };
  for (const l of lines) {
    if (!Number.isInteger(l.quantity) || l.quantity < 0) throw new RangeError("quantity must be a non-negative integer");
    const revenue = l.unitPriceCents * l.quantity;
    const cogs = l.unitLandedCostCents * l.quantity;
    const refunds = l.refundedCents ?? 0;
    const net = revenue - refunds - cogs - l.feesCents - l.shippingCostCents;
    r.units += l.quantity;
    r.revenueCents += revenue;
    r.refundsCents += refunds;
    r.cogsCents += cogs;
    r.feesCents += l.feesCents;
    r.shippingCents += l.shippingCostCents;
    r.netProfitCents += net;
    const ch = (r.byChannel[l.channel] ??= { revenueCents: 0, netProfitCents: 0, units: 0 });
    ch.revenueCents += revenue - refunds;
    ch.netProfitCents += net;
    ch.units += l.quantity;
  }
  r.marginBps = ratioBps(r.netProfitCents, r.revenueCents - r.refundsCents);
  return r;
}
