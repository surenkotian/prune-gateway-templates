/**
 * Prune drop-in for multi-tenant SaaS and AI agencies.
 *
 * Point the official OpenAI SDK at Prune, tag every request with the end
 * customer's id, and handle per-customer hard budget caps without crashing.
 *
 * Setup:
 *   npm install openai
 *   export PRUNE_API_KEY=prune_...        # from app.withprune.com > Connect > API Keys
 *   Save your provider key in the Prune vault (Connect > Providers).
 *   Set each customer's monthly hard budget in the Prune dashboard.
 *
 * Shadow mode: set PRUNE_SHADOW=true (or pass { shadow: true }) to send
 * X-Prune-Shadow: true. Prune then runs its dry run and forwards the original
 * request upstream unchanged, so live output is not altered.
 */

import OpenAI from "openai";

export const PRUNE_BASE_URL = "https://api.withprune.com/v1";

export type PruneOutcome =
  | "ok"
  | "customer_budget_cap"
  | "rate_or_shield_limit"
  | "plan_limit"
  | "key_rejected"
  | "error";

export interface PruneReceiptInfo {
  /** Signed receipt object when the response body carries prune_metadata. */
  receipt: Record<string, unknown> | null;
  /** Request id bound into the signed receipt, falling back to the completion id. */
  receiptRequestId: string | null;
  receiptSignature: string | null;
  receiptSignedAt: string | null;
  shadowMode: boolean;
}

export interface PruneResult {
  ok: boolean;
  outcome: PruneOutcome;
  status: number;
  customerId: string;
  /** Assistant text on success. */
  reply: string | null;
  completion: OpenAI.Chat.Completions.ChatCompletion | null;
  receipt: PruneReceiptInfo;
  /** Present when the customer's hard budget is exhausted. */
  budget: { capUsd: number | null; spentUsd: number | null } | null;
  errorMessage: string | null;
}

export interface AskOptions {
  customerId: string;
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  model?: string;
  maxTokens?: number;
  temperature?: number;
  /** Overrides PRUNE_SHADOW for this request. */
  shadow?: boolean;
  /** Optional feature tag, sent as X-Prune-Feature-Id. */
  featureId?: string;
}

function envShadow(): boolean {
  return ["1", "true", "yes", "on"].includes((process.env.PRUNE_SHADOW ?? "").trim().toLowerCase());
}

export function createPruneClient(apiKey = process.env.PRUNE_API_KEY): OpenAI {
  if (!apiKey) throw new Error("PRUNE_API_KEY is not set");
  return new OpenAI({
    apiKey,
    baseURL: PRUNE_BASE_URL,
    maxRetries: 1,
    timeout: 120_000,
  });
}

function header(headers: Headers | undefined, name: string): string | null {
  if (!headers) return null;
  const v = headers.get(name);
  return v === null || v === undefined ? null : v;
}

function readReceipt(body: unknown, headers: Headers | undefined): PruneReceiptInfo {
  const b = (body ?? {}) as Record<string, unknown>;
  const meta = (b.prune_metadata && typeof b.prune_metadata === "object"
    ? (b.prune_metadata as Record<string, unknown>)
    : null);
  const completionId = typeof b.id === "string" ? b.id : null;
  return {
    receipt: meta,
    receiptRequestId:
      (meta && typeof meta.receipt_request_id === "string" ? meta.receipt_request_id : null) ?? completionId,
    receiptSignature:
      (meta && typeof meta.receipt_signature === "string" ? meta.receipt_signature : null) ??
      header(headers, "x-prune-receipt-signature"),
    receiptSignedAt:
      (meta && typeof meta.receipt_signed_at === "string" ? meta.receipt_signed_at : null) ??
      header(headers, "x-prune-receipt-signed-at"),
    shadowMode:
      header(headers, "x-prune-shadow") === "true" || Boolean(meta && meta.shadow_mode),
  };
}

function errorDetail(err: InstanceType<typeof OpenAI.APIError>): Record<string, unknown> {
  const e = err.error as Record<string, unknown> | undefined;
  if (e && typeof e === "object") {
    const d = e.detail;
    if (d && typeof d === "object") return d as Record<string, unknown>;
    return e;
  }
  return {};
}

/**
 * Send one chat request for one customer through Prune.
 * Never throws on budget caps or plan limits: check result.ok and result.outcome.
 */
export async function askForCustomer(client: OpenAI, opts: AskOptions): Promise<PruneResult> {
  const customerId = opts.customerId.trim();
  if (!customerId) throw new Error("customerId is required so spend is tracked per customer");

  const shadow = opts.shadow ?? envShadow();
  const headers: Record<string, string> = {
    "X-Prune-Customer-Id": customerId.slice(0, 128),
    "X-Prune-Shadow": shadow ? "true" : "false",
  };
  if (opts.featureId) headers["X-Prune-Feature-Id"] = opts.featureId.slice(0, 128);

  const emptyReceipt: PruneReceiptInfo = {
    receipt: null,
    receiptRequestId: null,
    receiptSignature: null,
    receiptSignedAt: null,
    shadowMode: false,
  };

  try {
    const { data, response } = await client.chat.completions
      .create(
        {
          model: opts.model ?? "gpt-4o-mini",
          messages: opts.messages,
          ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
          ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        },
        { headers },
      )
      .withResponse();

    return {
      ok: true,
      outcome: "ok",
      status: response.status,
      customerId,
      reply: data.choices?.[0]?.message?.content ?? null,
      completion: data,
      receipt: readReceipt(data, response.headers),
      budget: null,
      errorMessage: null,
    };
  } catch (err) {
    if (!(err instanceof OpenAI.APIError)) throw err;
    const status = err.status ?? 0;
    const detail = errorDetail(err);
    const shieldCode = header(err.headers, "x-prune-shield-code") ?? "";
    const code = typeof detail.code === "string" ? detail.code : shieldCode;

    let outcome: PruneOutcome = "error";
    if (status === 429 && code === "customer_budget") outcome = "customer_budget_cap";
    else if (status === 429) outcome = "rate_or_shield_limit";
    else if (status === 402) outcome = "plan_limit";
    else if (status === 401 || status === 403) outcome = "key_rejected";

    return {
      ok: false,
      outcome,
      status,
      customerId,
      reply: null,
      completion: null,
      receipt: emptyReceipt,
      budget:
        outcome === "customer_budget_cap"
          ? {
              capUsd: typeof detail.cap_usd === "number" ? detail.cap_usd : null,
              spentUsd: typeof detail.spent_usd === "number" ? detail.spent_usd : null,
            }
          : null,
      errorMessage: typeof detail.message === "string" ? detail.message : err.message,
    };
  }
}

/**
 * Check a signed receipt with Prune's public verify endpoint.
 * Pass the prune_metadata object from the response.
 */
export async function verifyReceipt(receipt: Record<string, unknown>): Promise<{ valid: boolean; reason?: string }> {
  const res = await fetch("https://api.withprune.com/v1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ receipt }),
  });
  if (!res.ok) return { valid: false, reason: `verify returned HTTP ${res.status}` };
  return (await res.json()) as { valid: boolean; reason?: string };
}

// Example usage:
//
// const prune = createPruneClient();
// const result = await askForCustomer(prune, {
//   customerId: "acme-co",
//   messages: [{ role: "user", content: "Summarise this ticket" }],
// });
// if (result.outcome === "customer_budget_cap") {
//   // Tell the customer they hit their monthly AI budget and notify your team.
// } else if (result.ok) {
//   console.log(result.reply, result.receipt.receiptRequestId);
// }
