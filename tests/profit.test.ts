import { describe, expect, it } from "vitest";
import { applyRate, ratioBps } from "../src/core/money.js";
import { breakEvenPrice, marketplaceFees, minimumPriceForMargin, profitReport, unitEconomics } from "../src/core/profit.js";

const product = {
  sellingPriceCents: 54_900, landedCostCents: 21_200, shippingCostCents: 1_200,
  channelFees: [
    { channel: "shopify" as const, feeRateBps: 290, fixedFeeCents: 30 },
    { channel: "amazon" as const, feeRateBps: 1500, fixedFeeCents: 0 },
  ],
};

describe("profit calculations", () => {
  it("applies basis-point rates with half-up rounding in integer cents", () => {
    expect(applyRate(54_900, 290)).toBe(1_592); // 1592.1
    expect(applyRate(1_050, 1500)).toBe(158);   // 157.5 -> 158
    expect(ratioBps(1, 3)).toBe(3333);
    expect(ratioBps(5, 0)).toBeNull();
  });

  it("computes Shopify unit economics", () => {
    const e = unitEconomics(product, "shopify");
    expect(e.marketplaceFeesCents).toBe(1_622);           // 1592 + 30
    expect(e.totalCostCents).toBe(21_200 + 1_622 + 1_200);
    expect(e.netProfitCents).toBe(54_900 - 24_022);       // 30,878
    expect(e.marginBps).toBe(5624);                       // 56.24%
    expect(e.roiBps).toBe(14565);
  });

  it("computes Amazon unit economics with a 15% referral fee", () => {
    const e = unitEconomics(product, "amazon");
    expect(e.marketplaceFeesCents).toBe(8_235);
    expect(e.netProfitCents).toBe(54_900 - 21_200 - 8_235 - 1_200);
  });

  it("throws for a channel without a fee schedule", () => {
    expect(() => unitEconomics(product, "walmart")).toThrow(/No fee schedule/);
  });

  it("negative margin when price is below cost", () => {
    const e = unitEconomics({ ...product, sellingPriceCents: 20_000 }, "shopify");
    expect(e.netProfitCents).toBeLessThan(0);
    expect(e.marginBps).toBeLessThan(0);
  });

  it("minimum price for a target margin actually achieves that margin and is minimal", () => {
    for (const target of [0, 1500, 3000, 5000]) {
      for (const ch of ["shopify", "amazon"] as const) {
        const p = minimumPriceForMargin(product, ch, target);
        const at = unitEconomics({ ...product, sellingPriceCents: p }, ch);
        expect(at.netProfitCents * 10_000).toBeGreaterThanOrEqual(target * p);
        const below = unitEconomics({ ...product, sellingPriceCents: p - 1 }, ch);
        expect(below.netProfitCents * 10_000).toBeLessThan(target * (p - 1));
      }
    }
    expect(unitEconomics({ ...product, sellingPriceCents: breakEvenPrice(product, "shopify") }, "shopify").netProfitCents).toBeGreaterThanOrEqual(0);
  });

  it("rejects impossible margin targets", () => {
    expect(() => minimumPriceForMargin(product, "amazon", 8600)).toThrow(RangeError);
  });

  it("marketplace fee = rate x price + fixed", () => {
    expect(marketplaceFees(10_000, 1325, 40)).toBe(1_365);
  });

  it("aggregates a profit report by channel, including refunds", () => {
    const r = profitReport([
      { channel: "shopify", quantity: 2, unitPriceCents: 10_000, unitLandedCostCents: 4_000, feesCents: 640, shippingCostCents: 1_000 },
      { channel: "amazon", quantity: 1, unitPriceCents: 10_000, unitLandedCostCents: 4_000, feesCents: 1_500, shippingCostCents: 0, refundedCents: 10_000 },
    ], 2);
    expect(r).toMatchObject({ orders: 2, units: 3, revenueCents: 30_000, refundsCents: 10_000, cogsCents: 12_000, feesCents: 2_140, shippingCents: 1_000 });
    expect(r.netProfitCents).toBe(30_000 - 10_000 - 12_000 - 2_140 - 1_000);
    expect(r.byChannel.shopify).toEqual({ revenueCents: 20_000, netProfitCents: 20_000 - 8_000 - 640 - 1_000, units: 2 });
    expect(r.byChannel.amazon!.netProfitCents).toBe(-5_500);
    expect(r.marginBps).toBe(ratioBps(4_860, 20_000));
  });

  it("empty report has null margin", () => {
    expect(profitReport([], 0).marginBps).toBeNull();
  });
});
