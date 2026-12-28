"""Prune drop-in for multi-tenant SaaS and AI agencies.

Point the official OpenAI SDK at Prune, tag every request with the end
customer's id, and handle per-customer hard budget caps without crashing.

Setup:
    pip install openai
    export PRUNE_API_KEY=prune_...        # app.withprune.com > Connect > API Keys
    Save your provider key in the Prune vault (Connect > Providers).
    Set each customer's monthly hard budget in the Prune dashboard.

Shadow mode: set PRUNE_SHADOW=true (or pass shadow=True) to send
X-Prune-Shadow: true. Prune then runs its dry run and forwards the original
request upstream unchanged, so live output is not altered.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

import httpx
from openai import APIError, APIStatusError, OpenAI

PRUNE_BASE_URL = "https://api.withprune.com/v1"


@dataclass
class PruneReceiptInfo:
    receipt: Optional[Dict[str, Any]] = None
    receipt_request_id: Optional[str] = None
    receipt_signature: Optional[str] = None
    receipt_signed_at: Optional[str] = None
    shadow_mode: bool = False


@dataclass
class PruneResult:
    ok: bool
    outcome: str  # ok | customer_budget_cap | rate_or_shield_limit | plan_limit | key_rejected | error
    status: int
    customer_id: str
    reply: Optional[str] = None
    completion: Any = None
    receipt: PruneReceiptInfo = field(default_factory=PruneReceiptInfo)
    budget_cap_usd: Optional[float] = None
    budget_spent_usd: Optional[float] = None
    error_message: Optional[str] = None


def _env_shadow() -> bool:
    return os.environ.get("PRUNE_SHADOW", "").strip().lower() in ("1", "true", "yes", "on")


def create_prune_client(api_key: Optional[str] = None) -> OpenAI:
    key = api_key or os.environ.get("PRUNE_API_KEY")
    if not key:
        raise RuntimeError("PRUNE_API_KEY is not set")
    return OpenAI(api_key=key, base_url=PRUNE_BASE_URL, max_retries=1, timeout=120.0)


def _read_receipt(body: Dict[str, Any], headers: Any) -> PruneReceiptInfo:
    meta = body.get("prune_metadata") if isinstance(body.get("prune_metadata"), dict) else None
    completion_id = body.get("id") if isinstance(body.get("id"), str) else None
    get = headers.get if headers is not None else (lambda _k: None)
    return PruneReceiptInfo(
        receipt=meta,
        receipt_request_id=(meta or {}).get("receipt_request_id") or completion_id,
        receipt_signature=(meta or {}).get("receipt_signature") or get("x-prune-receipt-signature"),
        receipt_signed_at=(meta or {}).get("receipt_signed_at") or get("x-prune-receipt-signed-at"),
        shadow_mode=(get("x-prune-shadow") == "true") or bool((meta or {}).get("shadow_mode")),
    )


def _error_detail(err: APIStatusError) -> Dict[str, Any]:
    body = err.body
    if isinstance(body, dict):
        detail = body.get("detail")
        if isinstance(detail, dict):
            return detail
        return body
    return {}


def ask_for_customer(
    client: OpenAI,
    customer_id: str,
    messages: List[Dict[str, Any]],
    model: str = "gpt-4o-mini",
    max_tokens: Optional[int] = None,
    temperature: Optional[float] = None,
    shadow: Optional[bool] = None,
    feature_id: Optional[str] = None,
) -> PruneResult:
    """Send one chat request for one customer through Prune.

    Does not raise on budget caps or plan limits. Check result.ok and result.outcome.
    """
    customer_id = (customer_id or "").strip()
    if not customer_id:
        raise ValueError("customer_id is required so spend is tracked per customer")

    use_shadow = _env_shadow() if shadow is None else shadow
    headers = {
        "X-Prune-Customer-Id": customer_id[:128],
        "X-Prune-Shadow": "true" if use_shadow else "false",
    }
    if feature_id:
        headers["X-Prune-Feature-Id"] = feature_id[:128]

    params: Dict[str, Any] = {"model": model, "messages": messages}
    if max_tokens is not None:
        params["max_tokens"] = max_tokens
    if temperature is not None:
        params["temperature"] = temperature

    try:
        raw = client.chat.completions.with_raw_response.create(**params, extra_headers=headers)
        completion = raw.parse()
        body = raw.http_response.json()
        reply = None
        if completion.choices and completion.choices[0].message:
            reply = completion.choices[0].message.content
        return PruneResult(
            ok=True,
            outcome="ok",
            status=raw.status_code,
            customer_id=customer_id,
            reply=reply,
            completion=completion,
            receipt=_read_receipt(body if isinstance(body, dict) else {}, raw.headers),
        )
    except APIStatusError as err:
        status = err.status_code
        detail = _error_detail(err)
        shield_code = err.response.headers.get("x-prune-shield-code", "") if err.response is not None else ""
        code = detail.get("code") or shield_code

        outcome = "error"
        if status == 429 and code == "customer_budget":
            outcome = "customer_budget_cap"
        elif status == 429:
            outcome = "rate_or_shield_limit"
        elif status == 402:
            outcome = "plan_limit"
        elif status in (401, 403):
            outcome = "key_rejected"

        return PruneResult(
            ok=False,
            outcome=outcome,
            status=status,
            customer_id=customer_id,
            budget_cap_usd=detail.get("cap_usd") if outcome == "customer_budget_cap" else None,
            budget_spent_usd=detail.get("spent_usd") if outcome == "customer_budget_cap" else None,
            error_message=detail.get("message") if isinstance(detail.get("message"), str) else str(err),
        )
    except APIError as err:
        # Connection errors, timeouts.
        return PruneResult(
            ok=False,
            outcome="error",
            status=0,
            customer_id=customer_id,
            error_message=str(err),
        )


def verify_receipt(receipt: Dict[str, Any]) -> Dict[str, Any]:
    """Check a signed receipt (the prune_metadata object) with Prune's public verify endpoint."""
    res = httpx.post("https://api.withprune.com/v1/verify", json={"receipt": receipt}, timeout=20.0)
    if res.status_code != 200:
        return {"valid": False, "reason": f"verify returned HTTP {res.status_code}"}
    return res.json()


if __name__ == "__main__":
    prune = create_prune_client()
    result = ask_for_customer(
        prune,
        customer_id="acme-co",
        messages=[{"role": "user", "content": "Summarise this ticket"}],
    )
    if result.outcome == "customer_budget_cap":
        print("acme-co hit its monthly AI budget", result.budget_spent_usd, "/", result.budget_cap_usd)
    elif result.ok:
        print(result.reply)
        print("receipt", result.receipt.receipt_request_id, result.receipt.receipt_signed_at)
    else:
        print(result.outcome, result.status, result.error_message)
