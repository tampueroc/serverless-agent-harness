# 5. Tools and the sandbox boundary

Tool execution is the part of the loop that *does things* — run shell, read
files, query APIs. It's also the part most people assume forces you back onto a
VM. It doesn't. But it *does* contain the one honest boundary of the thesis.

## The tool pipeline

The harness runs tools in three phases:

```
tool/call* -> pre-execute (ordered) -> execute (concurrent) -> post-execute (ordered) -> tool/result*
```

- **pre** and **post** are *ordered* — they need to happen in sequence.
- **execute** is *concurrent* — independent tool calls run in parallel.

This maps cleanly:

```mermaid
flowchart LR
  D["Driver"] -->|"tool/call events"| PRE["Lambda — ordered pre"]
  PRE --> Q[("SQS — Tool queue")]
  Q --> W1["Lambda worker"]
  Q --> W2["Lambda worker"]
  Q --> W3["Lambda worker"]
  W1 --> POST["Lambda — ordered post"]
  W2 --> POST
  W3 --> POST
  POST --> LOG[("Session log — tool/result")]
  POST --> S[("S3 — large payloads")]
```

- **Ordered pre/post** — a single Lambda that runs the ordered phases, or a
  Step Functions `Map` with a `Parallel` state.
- **Concurrent execute** — an SQS standard queue with many Lambda workers. The
  queue is the concurrency primitive.
- **Results** — small results go straight into the `tool/result` event; large
  payloads go to S3 with a pointer in the event.

## Classifying tools: what fits Lambda, what doesn't

Most agent tools are *boring* from a compute standpoint. "Read a document from
S3," "parse this PDF," "call this external API," "query this database" — these
are **I/O-bound, short, and stateless**. They sit comfortably inside every
Lambda limit, and they're the common case.

Classify a tool along three axes, and the placement follows:

| Tool class | Examples | Why it fits (or not) | Where it runs |
|---|---|---|---|
| **I/O-bound, stateless** | read a doc, parse it, call an API, DB query | waits on S3/HTTP, seconds, no state | **Lambda, sync** |
| **CPU-bound burst** | parse a large PDF, resize images, compile code | needs CPU but finishes in seconds | **Lambda** — CPU scales with memory (up to ~6 vCPU) |
| **Long-running** | crawl a site, batch-process a big file, score a model | exceeds the 15-min cap | **async job** — enqueue, then notify on completion |
| **Stateful / arbitrary compute** | shell, filesystem, subprocess | needs a real FS | **Fargate** — the sandbox seam |

Lambda's hard limits are the only thing you're testing against:

| Limit | Value | What it means for tools |
|---|---|---|
| Timeout | 15 min | long jobs must become async |
| Memory (and CPU) | 10 GB → ~6 vCPU | GPU or heavy multi-core work goes to Fargate/EC2 |
| Filesystem | `/tmp`, ephemeral, 10 GB | documents live in S3; a real FS needs Fargate |

```mermaid
flowchart TD
  T["tool call"] --> D{"needs a real\nfilesystem / shell?"}
  D -->|"yes"| F["Fargate provider — sandbox seam"]
  D -->|"no"| R{"> 15 min\nor GPU?"}
  R -->|"no"| L["Lambda — sync\n(I/O-bound or burst CPU)"]
  R -->|"> 15 min"| A["async job\nenqueue → notify on completion"]
  R -->|"GPU / multi-core"| G["Fargate / EC2"]
```

**The point worth underlining:** "long-running" doesn't push you back to a VM —
it pushes you to *asynchrony*. The re-entrant driver already dispatches tools
and re-enters when the result arrives; a tool that takes an hour simply
produces its wake-up an hour later. The loop never blocks on a tool, so a slow
tool is just a slow event, not a stuck process.

## Idempotency and failure

SQS can deliver a message more than once. The workers must be idempotent:

```
worker(toolCallId):
  Try:  PutItem(tool/result, toolCallId)
        ConditionExpression: attribute_not_exists(toolCallId)
        -> we haven't done this before, run the tool
  Catch ConditionalCheckFailed:
        -> already done, return the existing result
```

The same conditional-write trick as everywhere else: the log's uniqueness *is*
the deduplication. A DLQ catches poison messages; a retry policy caps redrives.

## The honest boundary: the sandbox seam

Here's where a VM genuinely helps: a tool that runs arbitrary shell commands,
touches a filesystem, or spawns subprocesses.

Lambda's filesystem is `/tmp`, 512 MB–10 GB, **ephemeral**. That's fine for
many tools (HTTP calls, DB queries, API integrations — the majority of real
agent tools). It is *not* fine for a general shell sandbox.

But notice: **the loop doesn't care.** The loop calls a tool by name and gets a
result. *Who* executes it is a swappable provider — the deepseek-harness calls
this a "capability seam":

```mermaid
flowchart LR
  D["Driver"] -->|"tool: run_shell"| REG["Tool registry"]
  REG -->|"provider: Fargate"| F["Fargate sandbox"]
  REG -->|"provider: Lambda"| L["Lambda (API-style tools)"]
  F --> S[("S3 — artifacts")]
  L --> S
```

- **Lambda** provider for stateless tools (API calls, lookups, transforms).
- **Fargate/ECS** provider for shell, filesystem, and subprocess tools.

The key claim of this guide: **the sandbox being a VM does not make the loop a
VM.** The loop stays serverless; it just dispatches `run_shell` to a Fargate
task and waits for the result event. This is the difference between "the
harness runs on a VM" and "one swappable capability runs on a VM."

## Cold starts

The driver is on the hot path (every step), so it wants **provisioned
concurrency** or a warm instance. Tool workers are parallel and
latency-tolerant, so they're fine on **on-demand** scaling. Since LLM latency
is measured in seconds and a Lambda cold start in tens of milliseconds, the
cold-start concern is mostly theoretical on the driver path and irrelevant on
the tool path.

### AWS takeaway

> Tools are a queue → worker → result pipeline with idempotency enforced by
> conditional writes. The *typical* tool — read a document, parse it, call an
> API — is I/O-bound, short, and stateless: pure Lambda, no caveats. The
> exceptions are a taxonomy, not a redesign: long-running tools become async
> jobs (the driver already re-enters, so "slow" just means "wake me later"),
> and only the stateful shell/filesystem case points at Fargate. A VM in one
> seam is not a VM in the loop.
