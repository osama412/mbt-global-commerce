import { randomUUID } from "node:crypto";

/**
 * Outgoing email. Production uses Resend (https://resend.com) over HTTPS; without a key
 * the server falls back to a logging mailer that never sends anything.
 *
 * Only owner/staff account emails go through here (password resets, business alerts).
 * Customer messages are approval-gated and are not sent by this module.
 */

export interface EmailMessage {
  to: string[];
  subject: string;
  text: string;
  html?: string;
  /** Short label for logs and the provider dashboard, e.g. "password_reset". */
  tag: string;
  attachments?: { filename: string; content: Buffer }[];
}

/** `attempts`: how many requests were made (temporary failures are retried). */
export type SendResult =
  | { status: "sent"; id: string; attempts?: number }
  | { status: "logged" }
  | { status: "failed"; reason: string; attempts?: number };

export interface Mailer {
  readonly kind: "resend" | "log";
  send(msg: EmailMessage): Promise<SendResult>;
}

type FetchFn = typeof fetch;

export interface ResendConfig {
  apiKey: string;
  /** e.g. "MBT Global Commerce <alerts@mail.example.com>" on a domain verified in Resend. */
  from: string;
  fetch?: FetchFn;
  baseUrl?: string;
  timeoutMs?: number;
  /** Attempts per message for temporary failures (rate limit, 5xx, timeout, network). Default 3. */
  maxAttempts?: number;
  /** Injected in tests; waits between retries. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Worth retrying (same Idempotency-Key, so never a duplicate): 5xx (Resend had a problem), 429 for the
 * per-second rate limit (but not a daily or monthly quota, which a retry cannot fix), and 409
 * concurrent_idempotent_requests (an earlier attempt is still being processed; the retry gets its result).
 */
const TEMPORARY = (status: number, type: string) =>
  status >= 500 ||
  (status === 429 && !/quota_exceeded/.test(type)) ||
  (status === 409 && type.startsWith("concurrent_idempotent_requests"));
const MAX_WAIT_MS = 10_000;

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** Characters an iPhone or a notes app can add around a pasted key. JS `\s` covers spaces, tabs, line breaks,
 *  the non-breaking space and the byte-order mark; the rest are zero-width characters. */
const EDGE_JUNK = /^[\s\u200b-\u200d\u2060]+|[\s\u200b-\u200d\u2060]+$/g;

/** Facts about a stored API key that are safe to log: never the key, only its shape and last 4 characters. */
export interface ApiKeyFacts {
  /** Length as stored, and after removing invisible characters at the ends. */
  storedLength: number;
  cleanedLength: number;
  startsWithRe: boolean;
  /** Spaces, line breaks or invisible characters were found at the ends (removed before use). */
  junkAtEnds: boolean;
  /** Problems that removing the ends cannot fix. The key is not used while any remain. */
  problems: string[];
  /** The last 4 characters of the cleaned key, to compare with the copy saved in Passwords. */
  last4: string;
}

export function inspectApiKey(raw: string): ApiKeyFacts {
  const cleaned = raw.replace(EDGE_JUNK, "");
  const problems: string[] = [];
  if (/["'`\u2018\u2019\u201c\u201d]/.test(cleaned)) problems.push("it contains a quotation mark");
  if (/[\s\u200b-\u200d\u2060]/.test(cleaned)) problems.push("it contains a space, line break or invisible character");
  if (/[^\x21-\x7e]/.test(cleaned.replace(/[\s\u200b-\u200d\u2060]/g, ""))) problems.push("it contains a non-English character");
  if (!cleaned.startsWith("re_")) problems.push("it does not start with re_");
  return {
    storedLength: raw.length, cleanedLength: cleaned.length, startsWithRe: cleaned.startsWith("re_"),
    junkAtEnds: cleaned.length !== raw.length, problems, last4: cleaned.length >= 12 ? cleaned.slice(-4) : "",
  };
}

/** One line for the server log. Contains no secret beyond the last 4 characters. */
export function describeApiKey(f: ApiKeyFacts): string {
  const parts = [`${f.cleanedLength} characters`, `ends in ${f.last4 || "?"}`];
  if (f.junkAtEnds) parts.push(`${f.storedLength - f.cleanedLength} invisible character(s) at the ends were removed`);
  parts.push(f.problems.length ? `PROBLEM: ${f.problems.join("; ")}` : "format looks right");
  return parts.join(", ");
}

const AUTH_ERRORS = new Set(["missing_api_key", "invalid_api_key", "restricted_api_key", "suspended_api_key", "validation_error", "invalid_access", "invalid_permission"]);

/**
 * Resend's error type, safe to log. The type is a fixed word; the message is kept only for authentication
 * errors, whose texts are fixed ("API key is invalid"). Other messages can echo the request, so they are dropped.
 */
async function resendErrorType(res: Response): Promise<string> {
  try {
    const text = (await res.text()).slice(0, 2000);
    const body = JSON.parse(text) as { name?: unknown; message?: unknown };
    const name = typeof body.name === "string" && /^[a-z_]{1,40}$/.test(body.name) ? body.name : "";
    if (!name) return "";
    const auth = (res.status === 401 || res.status === 403) && AUTH_ERRORS.has(name);
    const msg = auth && typeof body.message === "string" ? body.message.replace(/[^\x20-\x7e]/g, "").slice(0, 120) : "";
    return msg ? `${name}: ${msg}` : name;
  } catch {
    return "";
  }
}

export type KeyCheck =
  | { verdict: "valid"; access: "full" | "sending_only" }
  | { verdict: "rejected" | "inactive" | "error"; status: number | null; detail: string };

const USER_AGENT = "mbt-global-commerce/1.0";

export class ResendMailer implements Mailer {
  readonly kind = "resend" as const;
  private readonly fetchFn: FetchFn;
  /** Shape of the stored key, for the startup log and the email check. */
  readonly keyFacts: ApiKeyFacts;
  private readonly apiKey: string;
  private readonly from: string;

  constructor(private readonly cfg: ResendConfig) {
    this.keyFacts = inspectApiKey(cfg.apiKey);
    if (!this.keyFacts.startsWithRe) throw new Error("RESEND_API_KEY does not look like a Resend key (it starts with re_).");
    this.apiKey = cfg.apiKey.replace(EDGE_JUNK, "");
    this.from = cfg.from.replace(EDGE_JUNK, "");
    if (!/<[^>]+@[^>]+>$|^[^\s@]+@[^\s@]+$/.test(this.from)) throw new Error("EMAIL_FROM must be an address or \"Name <address>\".");
    this.fetchFn = cfg.fetch ?? fetch;
  }

  /** The sender's domain (not secret), for the startup log. */
  get senderDomain(): string { return /@([^>\s]+)>?$/.exec(this.from)?.[1] ?? "?"; }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}`, "User-Agent": USER_AGENT, ...extra };
  }

  /**
   * Ask Resend whether it recognises the key, without sending an email. A send-only key may not list
   * domains, and Resend answers that with restricted_api_key, which also proves the key is real.
   */
  async checkKey(): Promise<KeyCheck> {
    if (this.keyFacts.problems.length) return { verdict: "error", status: null, detail: `not sent: ${this.keyFacts.problems.join("; ")}` };
    try {
      const res = await this.fetchFn(`${this.cfg.baseUrl ?? "https://api.resend.com"}/domains`, {
        method: "GET", headers: this.headers(), signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 10_000),
      });
      if (res.ok) return { verdict: "valid", access: "full" };
      const type = await resendErrorType(res);
      if (res.status === 401 && type.startsWith("restricted_api_key")) return { verdict: "valid", access: "sending_only" };
      if (res.status === 403 && /restricted_api_key|suspended_api_key/.test(type)) return { verdict: "inactive", status: 403, detail: type };
      if (res.status === 401 || res.status === 403) return { verdict: "rejected", status: res.status, detail: type || "no error type" };
      return { verdict: "error", status: res.status, detail: type || "unexpected answer" };
    } catch (err) {
      return { verdict: "error", status: null, detail: err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network error" };
    }
  }

  async send(msg: EmailMessage): Promise<SendResult> {
    const to = msg.to.filter((a) => EMAIL.test(a));
    if (!to.length) return { status: "failed", reason: "no valid recipients" };
    if (this.keyFacts.problems.length) return { status: "failed", reason: `RESEND_API_KEY is unusable: ${this.keyFacts.problems.join("; ")}` };
    // One key per message, reused by every retry: Resend sends a message at most once even if an
    // earlier attempt did go through and only its answer was lost.
    const idempotencyKey = randomUUID();
    const body = JSON.stringify({
      from: this.from, to, subject: msg.subject.slice(0, 200), text: msg.text,
      ...(msg.html ? { html: msg.html } : {}),
      ...(msg.attachments?.length ? { attachments: msg.attachments.map((a) => ({ filename: a.filename, content: a.content.toString("base64") })) } : {}),
      tags: [{ name: "category", value: msg.tag.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) }],
    });
    const max = Math.max(1, this.cfg.maxAttempts ?? 3);
    const sleep = this.cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let last: { reason: string; waitMs: number } = { reason: "not sent", waitMs: 0 };
    for (let attempt = 1; attempt <= max; attempt++) {
      if (attempt > 1) await sleep(last.waitMs);
      try {
        const res = await this.fetchFn(`${this.cfg.baseUrl ?? "https://api.resend.com"}/emails`, {
          method: "POST",
          headers: { ...this.headers(), "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
          body,
          signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 10_000),
        });
        if (res.ok) {
          const json = (await res.json().catch(() => ({}))) as { id?: unknown };
          return { status: "sent", id: typeof json.id === "string" ? json.id : "unknown", attempts: attempt };
        }
        const retryAfter = Number(res.headers.get("retry-after"));
        const type = await resendErrorType(res); // only Resend's error type, never the request or the key
        const reason = `Resend returned ${res.status}${type ? ` (${type})` : ""}`;
        if (!TEMPORARY(res.status, type)) return { status: "failed", reason, attempts: attempt };
        last = { reason, waitMs: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, MAX_WAIT_MS) : 1000 * attempt };
      } catch (err) {
        last = { reason: err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network error", waitMs: 1000 * attempt };
      }
    }
    return { status: "failed", reason: last.reason, attempts: max };
  }
}

/**
 * Development fallback. Prints the message so flows can be tested locally. In production it
 * prints only the subject: reset links are credentials and must not land in logs.
 */
export class LogMailer implements Mailer {
  readonly kind = "log" as const;
  readonly sent: EmailMessage[] = [];
  constructor(private readonly opts: { production: boolean; log?: (line: string) => void } = { production: false }) {}
  async send(msg: EmailMessage): Promise<SendResult> {
    this.sent.push(msg);
    const log = this.opts.log ?? ((l: string) => console.log(l));
    if (this.opts.production) log(`[email not sent: RESEND_API_KEY is not set] ${msg.tag}: "${msg.subject}"`);
    else log(`[dev email] to=${msg.to.join(",")} subject="${msg.subject}"\n${msg.text}`);
    return { status: "logged" };
  }
}

/** Startup report for the server log: the key's shape, then Resend's verdict on it. Never prints the key. */
export async function emailStartupReport(mailer: Mailer): Promise<string[]> {
  if (!(mailer instanceof ResendMailer)) return [];
  const lines = [`Email: Resend key ${describeApiKey(mailer.keyFacts)}; sender domain ${mailer.senderDomain}.`];
  const c = await mailer.checkKey();
  lines.push(c.verdict === "valid"
    ? `Email: Resend accepts this key (${c.access === "full" ? "full access" : "sending access"}).`
    : `Email: Resend did not accept this key: ${c.verdict}${c.status ? ` (${c.status})` : ""}, ${c.detail}.`);
  return lines;
}

export function mailerFromEnv(env: NodeJS.ProcessEnv, fetchFn?: FetchFn): Mailer {
  const production = env.NODE_ENV === "production";
  if (!env.RESEND_API_KEY) return new LogMailer({ production });
  if (!env.EMAIL_FROM) throw new Error("EMAIL_FROM is required when RESEND_API_KEY is set.");
  return new ResendMailer({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM, ...(fetchFn ? { fetch: fetchFn } : {}) });
}

/** Minimal HTML escaping for email bodies. */
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
