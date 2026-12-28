# Prune templates for AI agencies and multi-tenant SaaS

Drop Prune in front of your clients' AI requests in about 2 minutes. One base URL change gives you:

- **Key vault + instant revoke.** Your provider key lives in the Prune vault, not in n8n credentials, client apps or `.env` files. Revoke a Prune key instantly if it leaks.
- **Per-client hard caps.** Send `X-Prune-Customer-Id` with each request. Prune tracks spend per client, and a client with a monthly hard budget set in the dashboard is stopped with HTTP 429 (`code: customer_budget`) once that budget is used up.
- **PII redaction.** Personal data is masked before the request leaves for the provider.
- **Signed receipts.** Each request carries a signed receipt you can check at [withprune.com/verify](https://www.withprune.com/verify) or with `POST https://api.withprune.com/v1/verify`.
- **Shadow mode.** Send `X-Prune-Shadow: true` and Prune runs its dry run while forwarding the original request upstream unchanged, so live output stays the same while you evaluate.
- **Lower cost.** Up to 94% in our lab benchmarks.

Endpoint: `https://api.withprune.com/v1/chat/completions` (OpenAI-compatible). Auth: `Authorization: Bearer prune_...`.

Plans: Free, Starter $15/mo, Pro $49/mo. See [withprune.com](https://www.withprune.com).

## Before you start

1. Sign up at [app.withprune.com](https://app.withprune.com).
2. Save your provider key under **Connect > Providers**. It is stored in the vault.
3. Create a Prune API key under **Connect > API Keys**. It starts with `prune_`.
4. Set a monthly hard budget for each client in the dashboard (customer budgets). Revenue per client is entered manually there if you want margin per client.

## n8n: `n8n-multi-client-prune-workflow.json`

Import the file in n8n (Workflows > Import from file).

1. Create a **Header Auth** credential named `Prune API key`: Name `Authorization`, Value `Bearer prune_...`. Select it on the **Send through Prune** node.
2. On the **Alert agency** node, replace `https://example.com/agency-alerts` with your Slack, email or webhook endpoint.
3. Activate the workflow. Client systems POST to `/webhook/prune-client-ai`:

```json
{ "client_id": "acme", "messages": [{ "role": "user", "content": "Summarise this ticket" }], "model": "gpt-4o-mini" }
```

What it does:

- Reads `client_id` from the JSON body, the query string, or an `X-Client-Id` header, and sends it as `X-Prune-Customer-Id`.
- Sends the chat request to Prune.
- On success, logs the receipt id and signature time, and returns the reply plus `receipt_request_id` to the caller.
- When the client hits its hard budget (429, `customer_budget`), it posts an alert to the agency and replies 429 with a clear message instead of failing silently.
- Handles 402 (Prune plan limit), other 429s, and rejected keys the same way: alert the agency, reply with an error.
- Missing `client_id` or `messages` gets a 400.
- Optional: add `"shadow": true` to the webhook body to send `X-Prune-Shadow: true`.

Tested by importing into n8n 2.x and running the webhook end to end against a mock Prune endpoint for the success, shadow, budget cap, plan limit and missing-field cases.

## TypeScript: `multi-tenant-saas-ts/pruneClient.ts`

```bash
npm install openai
export PRUNE_API_KEY=prune_...
```

```ts
import { createPruneClient, askForCustomer } from "./pruneClient";

const prune = createPruneClient();
const result = await askForCustomer(prune, {
  customerId: "acme-co",
  messages: [{ role: "user", content: "Summarise this ticket" }],
});

if (result.outcome === "customer_budget_cap") {
  // This customer hit their monthly hard budget. Notify your team.
} else if (result.ok) {
  console.log(result.reply, result.receipt.receiptRequestId);
}
```

Shadow mode: set `PRUNE_SHADOW=true`, or pass `shadow: true` for one request.

Type-checked with `tsc --strict` against the current `openai` npm package, and run against a mock Prune endpoint.

## Python: `multi-tenant-saas-py/prune_client.py`

```bash
pip install openai httpx
export PRUNE_API_KEY=prune_...
python prune_client.py
```

```python
from prune_client import create_prune_client, ask_for_customer

prune = create_prune_client()
result = ask_for_customer(prune, "acme-co", [{"role": "user", "content": "Summarise this ticket"}])

if result.outcome == "customer_budget_cap":
    pass  # this customer hit their monthly hard budget, notify your team
elif result.ok:
    print(result.reply, result.receipt.receipt_request_id)
```

Shadow mode: set `PRUNE_SHADOW=true`, or pass `shadow=True` for one request.

Checked with `python3 -m py_compile`, and run against a mock Prune endpoint on openai 1.12 and 3.50.

## Outcomes returned by the TypeScript and Python helpers

| outcome | meaning |
| --- | --- |
| `ok` | Request succeeded |
| `customer_budget_cap` | 429, this customer's monthly hard budget is used up |
| `rate_or_shield_limit` | 429 from another Shield limit, such as loop or rate protection |
| `plan_limit` | 402, the Prune plan's monthly request limit is reached |
| `key_rejected` | 401 or 403, the Prune key is wrong or revoked |
| `error` | Anything else, including connection errors |

## Receipts

The signed receipt is the `prune_metadata` object. Depending on the route, it arrives in the response body or its fields arrive as `X-Prune-Receipt-*` headers. The templates read both, and fall back to the completion `id` for the request id. To verify, POST the full `prune_metadata` object as `{ "receipt": ... }` to `https://api.withprune.com/v1/verify`.

Questions: hello@withprune.com
