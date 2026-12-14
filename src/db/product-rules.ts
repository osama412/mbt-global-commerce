import { ProductSchema, canTransition, type Product } from "../core/product.js";

/** A business-rule violation (as opposed to bad input or a bug). Mapped to HTTP 409. */
export class DomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainError";
  }
}

/** Shared by every repository: validation and the status rules for a product write. */
export function prepareProductUpsert(input: unknown, existing: Product | undefined): Product {
  const product = ProductSchema.parse(input);
  if (existing && existing.status !== product.status && !canTransition(existing.status, product.status)) {
    throw new DomainError(`Invalid status change ${existing.status} -> ${product.status}`);
  }
  if (!existing && product.status === "active") {
    throw new DomainError("New products cannot be created active; they must go through approval");
  }
  return product;
}
