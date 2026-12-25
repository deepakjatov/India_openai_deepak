# Tomato AI Platform

Tomato gives teams one OpenAI-compatible gateway for OpenAI and Gemini. It routes traffic across providers, enforces team quotas, strips personal identifiers before forwarding requests, and records usage. The control plane manages keys, policies, prompt versions, and evals. The reference refund agent calls the same gateway and reads a mock orders database.

## Run locally

Install Node.js 22.13 or later and start the demo.

```sh
npm ci
npm run dev
```

Open [the local dashboard](http://127.0.0.1:3400). The local demo binds to loopback, uses deterministic simulated providers, and stores state in `data/tomato.sqlite`. It generates starter traffic on first launch. **Try the refund agent** with `TM-1042`, then open either tool trace. In **Evaluations**, run the included refund-triage dataset against v1 and v2. The 2×2 run has 24 cases across the two models.

## Gateway quick start

Create a team under **Teams & keys** and copy its API key. For the local demo, set the base URL for the OpenAI SDK's Chat Completions API to `http://127.0.0.1:3400/v1`.

```sh
curl http://127.0.0.1:3400/v1/chat/completions \
  -H "Authorization: Bearer YOUR_TOMATO_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"What is your refund policy?"}]}'
```

| Contract | Behavior |
| --- | --- |
| `POST /v1/chat/completions` | Bearer team key. Text messages, function tools, native SSE with `stream: true`, and optional terminal usage with `stream_options.include_usage: true`. |
| `GET /v1/models` | Configured model IDs. A recognized model or provider name gets preference. Unknown names including `auto` follow team policy. |
| `X-Tomato-Route` | Matches a team's named policy override. The policies are `cheapest`, `fastest`, and `best_quality`. |
| `X-Tomato-Cache: bypass` | Opt out of cache lookup and writes. |
| `tomato.prompt` | An object with `slug`, optional integer `version`, and string `variables`. Omitting the version resolves the active registry version. |
| `X-Tomato-Trace-Id` | Gateway response header. Look up the identifier under **Request traces**. |

### Evaluator hooks

Set `ENABLE_EVAL_HOOKS=true` on the evaluation instance. Demo mode enables the hooks automatically.

- `POST /api/eval/team` accepts an optional JSON object with `rpm`, `budget_inr`, and `blocked_topics`. It returns `{"api_key":"..."}`.
- `GET /api/eval/providers` returns `{"providers":["openai","gemini"]}` when both providers are configured.
- `X-Tomato-Chaos: fail-provider=openai` makes the gateway skip OpenAI for that request. Select `model: "openai"` to exercise fallback explicitly. The same applies to `gemini`. Chaos bypasses the cache and does not alter breaker state.

### Review with your own provider keys

On the [hosted refund agent](https://tomato-ai-platform-gold.vercel.app/#agent), open **Use your provider keys**, enter a restricted key for OpenAI or Gemini, and try order `TM-1042`. A successful live response is labeled **Evaluator credentials**. Adding both keys lets the gateway fall back between the two providers.

To exercise the API, get a Tomato key from **API reference → Create evaluator key**, or call `POST /api/eval/team`. Include it in `Authorization: Bearer YOUR_TOMATO_KEY` and add one or both provider headers with each chat request:

| Header | Value |
| --- | --- |
| `X-Tomato-OpenAI-Key` | Your OpenAI project API key |
| `X-Tomato-Gemini-Key` | Your Gemini API key |
| `X-Tomato-Mode` (response) | `evaluator-keys` for requests using these credentials |

The gateway sends each credential to its matching provider using HTTPS. Tomato does not persist these credentials or place them in request traces. Usage is billed or counted against the evaluator's provider accounts. When keys are supplied, the request bypasses the semantic cache and shadow routing and only uses the supplied accounts.

For a scripted live check, set `TOMATO_URL`, `EVAL_OPENAI_API_KEY`, and `EVAL_GEMINI_API_KEY` in your environment, then run `npm run smoke:live`. This exercises the full gateway with streamed tool calls and forced fallback using your accounts. Automated graders need to pass the provider headers to exercise live inference on the hosted demo. Requests without the headers use its simulator.

## Deploy on Vercel

Import the Git repository as an **Other** project. [vercel.json](vercel.json) serves the dashboard and routes the gateway contract to the Node.js function.

1. Connect a Turso Cloud database through Vercel Storage. The integration supplies `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. For a self-managed database, set both as project environment variables.
2. Set `ADMIN_TOKEN` to a high-entropy secret of at least 24 characters, or set `ADMIN_TOKEN_HASH` to its SHA-256 hex digest. Use the original token to sign in through **Teams & keys**.
3. Add `OPENAI_API_KEY` and `GEMINI_API_KEY`, or set `USE_VERCEL_AI_GATEWAY=true` on a team with AI Gateway access and enable the project's OIDC token. Direct provider credentials take precedence for their corresponding provider.
4. For the competition deployment, set `ENABLE_EVAL_HOOKS=true`. To let reviewers see the dashboard and try the mock refund agent without an admin token, set `PUBLIC_EVAL_OVERVIEW=true`. `PLATFORM_BUDGET_INR` bounds admission across all teams on Vercel and defaults to ₹300 for the database's lifetime.
   Set `ENABLE_EVAL_BYOK=true` to allow request-scoped evaluator credentials. You can enable this with `DEMO_MODE=true` to preserve a simulator for visitors without credentials.
5. Redeploy after connecting storage or updating environment variables. Run `npm run smoke:live` with `TOMATO_URL` set to the production alias. This sends billable requests to both real providers.

`TOMATO_HOSTED_PREVIEW=true` enables a labeled, in-memory simulator only while Turso is unconfigured. Its data can reset between Vercel function instances. Connecting Turso and redeploying automatically selects live mode unless `DEMO_MODE=true` is set. Keep the production alias on Vercel for the review window. [Vercel Turso integration](https://vercel.com/marketplace/tursocloud), [AI Gateway authentication](https://vercel.com/docs/ai-gateway/authentication-and-byok)

See [ARCHITECTURE.md](ARCHITECTURE.md) for the deployment topology, data model, and trade-offs.

## Deploy with Docker and real providers

1. Copy [.env.example](.env.example) to `.env`. Set separate high-entropy `ADMIN_TOKEN` and `INTERNAL_TOKEN` values, each at least 24 characters. Set `OPENAI_API_KEY` and `GEMINI_API_KEY` with access to the configured models. Configure the per-million-token INR rates for your account and exchange rate.
2. On a host with Docker Compose, run `docker compose up --build -d`. Compose runs three containers with a shared local volume for SQLite. For a Node.js process supervisor on one host, `npm ci --omit=dev && npm start` launches the same three services on local ports.
3. Point an HTTPS reverse proxy at the published gateway address `127.0.0.1:3000`. Preserve the request Host, disable response buffering for SSE, and set the response timeout above the provider deadline. Keep the control and worker ports internal. Sign in to the dashboard with `ADMIN_TOKEN`.
4. On the evaluation instance, set the evaluator flag and run `npm run smoke:live` with `TOMATO_URL` set to its HTTPS URL. The smoke test checks each live provider's streamed tool call, final usage, and forced fallback. It sends billable model requests. Use `TOMATO_KEY` to reuse an existing team key.

The Compose baseline uses a single host and a persistent local volume. Preserve the DB volume with service upgrades. Keep `.env` and SQLite files out of the public repository. Limit traffic to evaluator hooks at the edge because enabling them allows anonymous callers to provision capped teams. [Docker Compose volumes](https://docs.docker.com/reference/compose-file/volumes/)

The adapters use the providers' Chat Completions interfaces. The default model IDs are `gpt-4.1-mini` and `gemini-2.5-flash`, configurable via environment. [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat/create), [Gemini OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai)

## Architecture and walkthrough

```mermaid
flowchart LR
    U[SDK clients] --> G[Gateway]
    A[Admin dashboard] --> G
    G --> C[Control plane]
    C --> R[Refund agent]
    R --> G
    R --> O[(Mock orders)]
    G --> P[OpenAI and Gemini]
    G -->|asynchronous batches| Q[Worker trace ingress]
    Q --> T[(Trace queue)]
    T --> S[(Trace store)]
    C --> S
    C --> J[(Eval jobs)]
    J --> W[Eval worker]
    W --> G
```

| Area | Implementation |
| --- | --- |
| Hot path | Key auth, RPM, prompt rendering, topic policy, PII scrub, cache lookup, quota reservation, provider dispatch, and accounting. The gateway can send the first SSE chunk as soon as the upstream produces one. Strict JSON validation buffers structured responses before sending them. |
| Retries and circuit breaker | Retry HTTP 408, 429, 5xx, connection errors, and timeouts once per eligible provider with jittered backoff, then fall back. Three consecutive retryable failures open a provider's breaker for 15 seconds. A single half-open probe closes it on success or reopens it on a retryable failure. After the first SSE event, an upstream failure is surfaced to the client because splicing streams would corrupt content or tool calls. |
| Quotas and spend | Per-key fixed-minute RPM and lifetime team limits. A SQLite write transaction reserves estimated input and maximum output before each provider attempt. Settlement uses reported token counts and configured list rates in micro-INR. Repair, shadow, and eval requests accrue independent usage. Trace rows flag missing usage on incomplete streams and expose the provider's reported counts when present. |
| Cache correctness | Short, deterministic, text-only prompts can use exact reuse. Supported FAQ, capital-city, and definition paraphrases can also reuse answers when they share a concept fingerprint and pass the configurable cosine threshold over local feature embeddings. Team, route, preferred model, policy, generation cap, and system messages scope keys. Personal context, quantities, negation, temporal qualifiers, structured outputs, tools, streams, and detected identifiers bypass reuse. Hits consume key RPM and zero provider tokens. |
| Guardrails | Block user topic phrases after Unicode normalization. Redact email, phone, Aadhaar, and PAN patterns, including Hindi digits, before reaching providers. Validate JSON output with Ajv and make one repair request if it fails. Trace metadata contains counts and outcome codes. |
| Prompts and evaluations | Versioned templates accept variables. Promotion updates the active version immediately. Eval jobs independently pin each model, score normalized exact match, and report accuracy, latency, spend, and errors. The worker checkpoints completed cases. |
| Tracing | The gateway publishes a bounded asynchronous batch to the worker. Worker ingress writes a durable queue, and the consumer transfers traces to the indexed store idempotently. The dashboard shows p50/p95, error rate, cache hits, attempts, and spend by team. Gateway restarts can lose batches still in memory. |
| Refund agent | The agent performs `lookup_order` and `check_refund_policy` on the orders database and exposes each gateway request trace. Order IDs must appear in the user's message. The mock workflow determines eligibility and explains the result. |

At 10× traffic, watch SQLite writer lock time and trace backlog first. Gateway streams consume concurrent sockets while every admission and settlement writes to the same SQLite file. Move shared quota state and cache to Redis, move control data to Postgres, and send traces to a separate durable broker and indexed store before scaling the gateway horizontally. The current breaker and shadow concurrency cap are per process.

### Bonus features

- Configure a **Shadow model** for asynchronous side-by-side comparison. **Request traces** shows candidate spend, latency, and exact answer agreement for paired requests.
- Configure a **Canary model** and traffic percentage to see control versus candidate latency, errors, and spend. Explicit model requests keep their requested preference.
- Connect an MCP client to `/mcp` using Streamable HTTP and `Authorization: Bearer ADMIN_TOKEN`. Call the read-only `team_spend_yesterday` tool to rank spend for the previous calendar day in India. The loopback demo token is `tomato-local-admin`. [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

## Verification

```sh
npm test
npm run bench
```

The load test starts fresh local services, opens 50 concurrent SSE responses, and checks each for a terminal `[DONE]`. On Windows with Node 22.19, after adding the Vercel storage adapter, the measured p50 gateway overhead was **0.78 ms** and p95 was **1.58 ms**. The p95 client round trip was **150 ms** with the 35 ms simulated upstream delay. Gateway overhead measures the time before the first upstream dispatch plus local work before SSE headers, excluding the first upstream response wait. These measurements represent the local simulator run. Use the live smoke test separately for deployment and provider verification.

## AI assistance

OpenAI Codex assisted with implementation, tests, dashboard design, documentation, and the Vercel port. The demo eval fixtures and responses are deterministic. Live deployments use OpenAI and Gemini through the configured provider adapters.
