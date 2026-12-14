import { describe, expect, it } from "vitest";
import { availableToSell, daysOfCover, fulfil, release, reorderPoint, reserve, stockAlert, suggestedReorderQty, type StockLevel } from "../src/core/inventory.js";

const s = (o: Partial<StockLevel> = {}): StockLevel => ({ sku: "MBT-WAT-0001", onHand: 20, reserved: 5, safetyStock: 3, fulfillmentMethod: "merchant", ...o });

describe("inventory calculations", () => {
  it("available to sell = on hand - reserved - safety stock, floored at 0", () => {
    expect(availableToSell(s())).toBe(12);
    expect(availableToSell(s({ onHand: 4, reserved: 2, safetyStock: 5 }))).toBe(0);
  });

  it("rejects negative or fractional counts", () => {
    expect(() => availableToSell(s({ onHand: -1 }))).toThrow(RangeError);
    expect(() => availableToSell(s({ reserved: 1.5 }))).toThrow(RangeError);
  });

  it("reorder point = ceil(daily sales x lead time) + safety stock", () => {
    expect(reorderPoint(0.8, 21, 2)).toBe(19); // ceil(16.8)=17 + 2
    expect(reorderPoint(0, 30, 0)).toBe(0);
  });

  it("days of cover", () => {
    expect(daysOfCover(30, 1.5)).toBe(20);
    expect(daysOfCover(10, 3)).toBe(3.3);
    expect(daysOfCover(10, 0)).toBe(Infinity);
  });

  it("suggested reorder quantity rounds up to case pack and is 0 when covered", () => {
    expect(suggestedReorderQty({ onHand: 5, reserved: 0, avgDailySales: 1, leadTimeDays: 10, targetCoverDays: 20, safetyStock: 5, casePack: 12 })).toBe(36); // need 35 -> shortfall 30 -> 36
    expect(suggestedReorderQty({ onHand: 500, reserved: 0, avgDailySales: 1, leadTimeDays: 10, targetCoverDays: 20, safetyStock: 5 })).toBe(0);
  });

  it("classifies stock levels", () => {
    expect(stockAlert(s({ onHand: 0, reserved: 0, safetyStock: 0 }), 1, 10).level).toBe("out_of_stock");
    expect(stockAlert(s({ onHand: 12, reserved: 0, safetyStock: 2 }), 1, 10).level).toBe("reorder");  // 12 <= ROP 12
    expect(stockAlert(s({ onHand: 15, reserved: 0, safetyStock: 2 }), 1, 10).level).toBe("low");      // cover 15 < 20
    expect(stockAlert(s({ onHand: 100, reserved: 0, safetyStock: 2 }), 1, 10).level).toBe("ok");
  });

  it("dropship SKUs never trigger reorder", () => {
    expect(stockAlert(s({ onHand: 3, reserved: 0, safetyStock: 0, fulfillmentMethod: "dropship" }), 5, 10).level).not.toBe("reorder");
  });

  it("reserve -> fulfil -> release keep counts consistent and never oversell", () => {
    let st = s({ onHand: 10, reserved: 0 });
    st = reserve(st, 4);
    expect(st).toMatchObject({ onHand: 10, reserved: 4 });
    st = fulfil(st, 3);
    expect(st).toMatchObject({ onHand: 7, reserved: 1 });
    st = release(st, 5);
    expect(st).toMatchObject({ onHand: 7, reserved: 0 });
    expect(() => reserve(st, 8)).toThrow(/Insufficient/);
    expect(() => fulfil(st, 1)).toThrow(/only 0 reserved/);
  });
});
