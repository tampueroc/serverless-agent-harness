# 6. Where serverless strains

A guide that only lists wins isn't honest. Here is where the thesis gets
uncomfortable, and how to decide whether you've crossed the line where a VM
actually is the right tool.

## The comfort zone: most harnesses never leave it

Before the caveats, be clear about the default case. If your harness loops
around three things —

1. **decision-making** (read the log, pick the next step),
2. **API requests** (the model, external services), and
3. **light data crunching** (query a table, join a few small tables, transform
   a document in memory) —

then the setup in this guide is **more than enough**. You are not skirting
Lambda limits; you are comfortably inside them.

- Decision-making is a pure function of the log — it *is* the driver.
- API requests are I/O-bound — Lambda's natural habitat.
- "Crunching data" that fits in Lambda memory (up to 10 GB) is ordinary
  compute; joins over tables small enough to hold in RAM are trivial.

For this case you need **none** of the escape hatches: no Step Functions, no
Fargate, no VM, no async-job gymnastics. Lambda + DynamoDB + SQS + S3 cover it
with room to spare. The sections below only matter when you *leave* this zone —
and most harnesses don't.

## The honest table

| Concern | Serverless reality | Verdict |
|---|---|---|
| **Idle cost** | Near-zero; you pay per step, not per hour. | 🟢 Win |
| **Scaling** | Tool workers and sessions scale independently, automatically. | 🟢 Win |
| **Durability / replay** | Log in DynamoDB, artifacts in S3 — resumable by construction. | 🟢 Win |
| **Observability** | Every transition is an event you can replay; no poking at a live process. | 🟢 Win |
| **Latency budget** | SQS poll + DynamoDB round trip ≈ milliseconds vs. LLM latency ≈ seconds. | 🟢 Fine |
| **Cold starts** | Tens of ms; irrelevant next to model latency; provisioned concurrency on the driver. | 🟢 Fine |
| **Streaming chunks** | Needs WebSocket API or Lambda streaming — more plumbing than a socket. | 🟡 Extra plumbing |
| **Sandbox / shell / fs** | Lambda `/tmp` is small and ephemeral. | 🟡 Needs Fargate seam |
| **Very long model calls** | Lambda caps at 15 min; some reasoning runs exceed it. | 🟡 Async or Fargate |
| **Tight sub-second interactive loops** | Per-step queue/db hops add up if you need <100 ms. | 🔴 Reconsider |

## The two failure modes that will actually bite you

### 1. Duplicate delivery

SQS guarantees *at least once*, and DynamoDB Streams can deliver a record more
than once. The fix everywhere is the same conditional write:

> Key every side-effecting transition on a unique event id, and let
> `attribute_not_exists` be your idempotency guard.

If your "claim," "tool result," and "step end" writes all follow this rule,
duplicates become no-ops instead of double-charges.

### 2. The 15-minute ceiling

A single Lambda invocation — and a single model call inside it — must finish
within 15 minutes. For almost all agent steps this is generous (most model
calls are seconds). But very long reasoning runs, or tools that take many
minutes, exceed it. Two exits:

- **Async**: the driver invokes the model in a *separate* Lambda that writes
  the result to the log and enqueues a wake-up. The driver never waits; it
  always re-enters. This is the same re-entrant pattern, just with the wait
  moved out of the function.
- **Fargate**: for genuinely unbounded work, run *that one step* on a
  container — again, a swappable seam, not a loop redesign.

## When you should reconsider a VM

Reach for a long-lived process only when **all three** are true:

1. You need **sub-100 ms interactive** round-trips (e.g., a REPL, a chatty
   terminal UI with local state).
2. Your **model or tool work is routinely unbounded** (multi-hour runs).
3. Your **sandbox is a first-class part of the product** (a persistent
   workspace/filesystem is the feature, not a tool).

Even then, the right move is usually a *hybrid*: keep the loop and log
serverless, and run only the latency-sensitive or unbounded seams on a
container. The thesis isn't "no process anywhere" — it's "the *core* loop
doesn't need one."

## The boundary, stated precisely

- **What's serverless** — the loop, the log, the inbox, the tool fan-out, the
  broadcast.
- **What might be a container** — the shell/filesystem sandbox, and (only in
  pathological cases) a single unbounded model call.
- **What is never a VM** — the *state* of the agent. That lives in DynamoDB and
  S3, and that's the part you'd lose if the process died.

### AWS takeaway

> You trade a little per-step latency and a little streaming plumbing for
> durability, replay, independent scaling, and zero idle cost. That trade is
> almost always worth it — and when it isn't, you confine the VM to a seam, not
> to the loop. The loop is a log and a function; the rest is negotiable.
