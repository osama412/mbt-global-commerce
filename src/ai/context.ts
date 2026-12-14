import type { ApprovalRequest, ApprovalService } from "../core/approvals.js";
import type { Principal } from "../core/rbac.js";
import { AI_AGENT_USER_ID, type CommerceRepository } from "../db/repositories.js";
import type { StructuredLlm } from "./llm.js";

export interface AiContext {
  llm: StructuredLlm;
  store: CommerceRepository;
  approvals: ApprovalService;
  /** The AI's own identity: role ai_agent, can request approvals but never decide or execute. */
  agent: Principal;
  now?: () => Date;
  limits?: { maxAdSpendPerCampaignCents: number; maxPurchaseOrderCents: number };
}

export interface AiServiceResult<T> {
  service: string;
  generatedAt: string;
  aiStatus: "ok" | "refused" | "offline" | "invalid" | "error" | "budget_exceeded" | "stopped" | "not_used";
  aiNote?: string;
  output: T;
  approvalsRequested: ApprovalRequest[];
}

export const AI_AGENT: Principal = { id: AI_AGENT_USER_ID, role: "ai_agent", displayName: "MBT AI Operations" };

export const DEFAULT_LIMITS = { maxAdSpendPerCampaignCents: 50_000, maxPurchaseOrderCents: 500_000 };
