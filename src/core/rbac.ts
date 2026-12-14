/**
 * Role-based access control. Deny by default: a permission not listed for a role is refused.
 * The AI agent role can read and propose, but never approve, execute, or touch credentials.
 */
export const ROLES = ["owner", "manager", "analyst", "ai_agent"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "products:read", "products:write",
  "orders:read",
  "inventory:read", "inventory:write",
  "finance:read",
  "research:read", "research:write",
  "ai:run",
  "approvals:read", "approvals:request", "approvals:decide", "approvals:execute",
  "marketplaces:read", "marketplaces:configure",
  "audit:read",
  "users:manage",
  "ops:stop", "ops:resume",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const MATRIX: Record<Role, readonly Permission[]> = {
  owner: PERMISSIONS,
  manager: [
    "products:read", "products:write", "orders:read", "inventory:read", "inventory:write",
    "research:read", "research:write", "ai:run", "approvals:read", "approvals:request", "marketplaces:read",
    "ops:stop", // anyone senior can pull the brake; only an owner can release it
  ],
  analyst: ["products:read", "orders:read", "inventory:read", "finance:read", "research:read", "approvals:read"],
  ai_agent: [
    "products:read", "orders:read", "inventory:read", "research:read", "research:write", "approvals:request",
  ],
};

export interface Principal {
  id: string;
  role: Role;
  displayName: string;
}

export function can(principal: Principal | null | undefined, permission: Permission): boolean {
  if (!principal) return false;
  const allowed = MATRIX[principal.role];
  return allowed !== undefined && allowed.includes(permission);
}

export class AccessDeniedError extends Error {
  constructor(public readonly permission: Permission) {
    super(`Access denied: missing permission ${permission}`);
    this.name = "AccessDeniedError";
  }
}

export function requirePermission(principal: Principal | null | undefined, permission: Permission): asserts principal is Principal {
  if (!can(principal, permission)) throw new AccessDeniedError(permission);
}
