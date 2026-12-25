# Tomato AI Platform Architecture

## Vercel

```mermaid
flowchart LR
    B[Browser] --> CDN[Dashboard assets]
    C[SDK clients] --> F[Vercel Node.js function]
    B --> F
    F --> G[Gateway routing and guardrails]
    F --> A[Control plane]
    A --> R[Mock refund agent]
    R --> G
    G --> L[OpenAI and Gemini]
    G --> D[(Turso SQLite)]
    A --> D
    F -->|waitUntil| W[Trace and eval jobs]
    W --> D
    W --> G
```

The local and Docker deployment runs the gateway, control plane, and worker as separate Node processes with SQLite WAL on a shared volume. Vercel runs those modules inside a stateless Node function. It uses Turso for persistence and schedules trace delivery and eval work after the response. The refund agent and evals enter the same gateway logic on both deployments.

## Data model

| Tables | State |
| --- | --- |
| `teams`, `keys`, `reservations` | Team policies and budgets, hashed key credentials, fixed-minute counters, and concurrent spend reservations |
| `provision_limits`, `system_teams` | Evaluation provisioning counter and stable service team IDs |
| `cache` | Team-scoped, expiring embedding candidates keyed by prompt context |
| `prompts`, `active_prompts` | Immutable prompt versions and current version pointers |
| `datasets`, `eval_runs` | Evaluation cases, job state, checkpoints, and comparison results |
| `trace_queue`, `traces` | Idempotent queue and trace records indexed by time and team |
| `orders` | Mock order IDs, items, states, and amounts |

## Trade-offs

- Authentication, rate limits, input guards, cache lookup, reservation, and provider dispatch are on the request path. The response waits for provider usage settlement, while trace ingestion runs after the response. Shared quota accounting uses database transactions.
- Circuit state is scoped to each process or warm function instance. On three consecutive retryable errors, it opens for 15 seconds and admits one half-open probe. Fallback is available before the first SSE event.
- Exact cache reuse requires the same team, route, model, and prompt context. Semantic reuse is limited to supported matching intent patterns and the configured cosine threshold. Structured, tool, and streaming requests bypass cache.
- Evaluators can authenticate to OpenAI or Gemini with request-scoped credentials. Only the supplied provider accounts are eligible for routing. These requests bypass caches and shadow calls. Trace data records the evaluator mode and provider usage without retaining the credential.
- Vercel evaluation jobs checkpoint completed cases in Turso. A long job yields at its time budget and can be resumed by the eval page's polling request. An interrupted trace delivery is recoverable once the row reached the database queue.
- At 10× traffic, the shared SQLite writer and regional database round trips become the first constraints. Moving admission counters and reservations to a regional atomic quota store and separating trace storage would reduce contention.
