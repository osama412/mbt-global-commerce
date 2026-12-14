import { createHash, timingSafeEqual } from "node:crypto";
import { ROLES, type Principal, type Role } from "../core/rbac.js";

export const sha256 = (s: string) => createHash("sha256").update(s).digest();

export interface TokenEntry {
  hash: Buffer;
  principal: Principal;
}

/** Minimum entropy for API tokens: 32 chars (e.g. `openssl rand -hex 32` gives 64). */
export const MIN_TOKEN_LENGTH = 32;

export class TokenRegistry {
  private entries: TokenEntry[] = [];

  add(rawToken: string, principal: Principal) {
    if (rawToken.length < MIN_TOKEN_LENGTH) throw new Error(`API token for ${principal.id} is too short (min ${MIN_TOKEN_LENGTH} chars)`);
    this.entries.push({ hash: sha256(rawToken), principal });
  }

  /** Constant-time comparison against every entry; raw tokens are never stored. */
  resolve(rawToken: string | undefined | null): Principal | null {
    if (!rawToken) return null;
    const candidate = sha256(rawToken);
    let found: Principal | null = null;
    for (const e of this.entries) {
      if (timingSafeEqual(e.hash, candidate)) found = e.principal;
    }
    return found;
  }

  get size() {
    return this.entries.length;
  }
}

export function tokensFromEnv(env: NodeJS.ProcessEnv): TokenRegistry {
  const reg = new TokenRegistry();
  if (env.OWNER_API_TOKEN) reg.add(env.OWNER_API_TOKEN, { id: "owner", role: "owner", displayName: "Owner" });
  for (const [i, pair] of (env.EXTRA_API_TOKENS ?? "").split(",").filter(Boolean).entries()) {
    const [role, token] = pair.split(":");
    if (!role || !token || !ROLES.includes(role as Role) || role === "owner") {
      throw new Error(`EXTRA_API_TOKENS entry ${i + 1} must be role:token with role manager|analyst|ai_agent`);
    }
    reg.add(token, { id: `${role}-${i + 1}`, role: role as Role, displayName: `${role} ${i + 1}` });
  }
  return reg;
}
