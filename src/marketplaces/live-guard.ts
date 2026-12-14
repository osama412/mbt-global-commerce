import type { ApprovalAction, ApprovalService } from "../core/approvals.js";
import type { Principal } from "../core/rbac.js";
import type { Channel } from "../core/product.js";
import type { AdapterMode } from "./types.js";

export interface LiveGuardConfig {
  /** Global kill switch: MARKETPLACE_LIVE_MODE=true. */
  liveModeEnabled: boolean;
  /** Channels whose seller account is approved and whose credentials are present. */
  approvedChannels: ReadonlySet<Channel>;
}

export class LiveModeBlockedError extends Error {
  constructor(reason: string) {
    super(`Live marketplace write blocked: ${reason}`);
    this.name = "LiveModeBlockedError";
  }
}

/**
 * Decides whether a marketplace write may go live. All four conditions must hold:
 * 1. global live mode switched on, 2. channel approved + credentialed,
 * 3. an approval id supplied, 4. that approval is owner-approved for this exact payload (consumed once).
 * If no approval id is given, the write runs as a dry run instead.
 */
export class LiveModeGuard {
  constructor(
    private readonly config: LiveGuardConfig,
    private readonly approvals: ApprovalService,
    private readonly executor: Principal,
  ) {}

  async authorize(channel: Channel, action: ApprovalAction, payload: unknown, approvalId?: string): Promise<AdapterMode> {
    if (!approvalId) return "dry_run";
    if (!this.config.liveModeEnabled) throw new LiveModeBlockedError("MARKETPLACE_LIVE_MODE is off");
    if (!this.config.approvedChannels.has(channel)) throw new LiveModeBlockedError(`${channel} seller account not approved/configured`);
    await this.approvals.consume(this.executor, approvalId, action, payload);
    return "live";
  }
}

export function liveGuardConfigFromEnv(env: NodeJS.ProcessEnv): LiveGuardConfig {
  const approved = new Set<Channel>();
  if (env.SHOPIFY_ADMIN_ACCESS_TOKEN && env.SHOPIFY_STORE_DOMAIN) approved.add("shopify");
  // Amazon, Walmart and eBay are added in Stage 4, only after seller-account approval.
  return { liveModeEnabled: env.MARKETPLACE_LIVE_MODE === "true", approvedChannels: approved };
}
