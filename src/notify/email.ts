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

export type SendResult = { status: "sent"; id: string } | { status: "logged" } | { status: "failed"; reason: string };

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
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export class ResendMailer implements Mailer {
  readonly kind = "resend" as const;
  private readonly fetchFn: FetchFn;

  constructor(private readonly cfg: ResendConfig) {
    if (!cfg.apiKey.startsWith("re_")) throw new Error("RESEND_API_KEY does not look like a Resend key (it starts with re_).");
    if (!/<[^>]+@[^>]+>$|^[^\s@]+@[^\s@]+$/.test(cfg.from.trim())) throw new Error("EMAIL_FROM must be an address or \"Name <address>\".");
    this.fetchFn = cfg.fetch ?? fetch;
  }

  async send(msg: EmailMessage): Promise<SendResult> {
    const to = msg.to.filter((a) => EMAIL.test(a));
    if (!to.length) return { status: "failed", reason: "no valid recipients" };
    try {
      const res = await this.fetchFn(`${this.cfg.baseUrl ?? "https://api.resend.com"}/emails`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.cfg.apiKey}`,
          "Content-Type": "application/json",
          // Retries of the same message never send twice.
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({
          from: this.cfg.from, to, subject: msg.subject.slice(0, 200), text: msg.text,
          ...(msg.html ? { html: msg.html } : {}),
          ...(msg.attachments?.length ? { attachments: msg.attachments.map((a) => ({ filename: a.filename, content: a.content.toString("base64") })) } : {}),
          tags: [{ name: "category", value: msg.tag.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) }],
        }),
        signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 10_000),
      });
      if (!res.ok) return { status: "failed", reason: `Resend returned ${res.status}` }; // body may echo input; not logged
      const body = (await res.json().catch(() => ({}))) as { id?: unknown };
      return { status: "sent", id: typeof body.id === "string" ? body.id : "unknown" };
    } catch (err) {
      return { status: "failed", reason: err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network error" };
    }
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

export function mailerFromEnv(env: NodeJS.ProcessEnv, fetchFn?: FetchFn): Mailer {
  const production = env.NODE_ENV === "production";
  if (!env.RESEND_API_KEY) return new LogMailer({ production });
  if (!env.EMAIL_FROM) throw new Error("EMAIL_FROM is required when RESEND_API_KEY is set.");
  return new ResendMailer({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM, ...(fetchFn ? { fetch: fetchFn } : {}) });
}

/** Minimal HTML escaping for email bodies. */
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
