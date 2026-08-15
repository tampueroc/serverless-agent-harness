# Serverless Agent Harness

**A visual guide for AWS-first developers.**

## The thesis

> **The core of an agentic loop does not require a VM.**
>
> An agent loop is a finite state machine whose entire state lives in an
> append-only event log. A VM is just one way to run the *execution* — the
> model calls and tool runs — and those are the most naturally stateless
> parts of the whole system.
>
> Split **state** from **execution**, and the harness becomes serverless:
> **DynamoDB** for the log, **SQS + DynamoDB Streams** for the wake-ups,
> **Lambda** for the steps, **S3** for the artifacts.

If you've built an agent harness before, you were probably told it needs a
long-lived process: a driver loop holding everything in RAM, an inbox it owns,
an event bus it runs. This guide argues the opposite — the loop is *safer and
simpler* when its state lives in a database and each step is a short-lived
function.

## The one diagram that matters

Every agent harness, however it's packaged, decomposes into three planes.
A VM conflation happens when you run all three in one process:

```mermaid
flowchart TB
  subgraph CLIENTS["Clients"]
    UI["SDK / UI"]
  end

  subgraph SIGNAL["Signal plane — wake-ups, not truth"]
    INBOX[("DynamoDB — Inbox")]
    WAKE[("SQS — Wake queue")]
    STREAM["DynamoDB Streams"]
    EB["EventBridge"]
  end

  subgraph COMPUTE["Compute plane — ephemeral, stateless"]
    DRIVER["Lambda — Driver (next_step)"]
    HOOKS["Lambda — Hook waterfalls"]
    TOOLS["Lambda — Tool workers"]
  end

  subgraph STATE["State plane — the truth"]
    LOG[("DynamoDB — Session log")]
    S3[("S3 — Artifacts")]
  end

  subgraph EXTERNAL["External / swappable"]
    MODEL["LLM provider"]
    SANDBOX["Fargate sandbox (fs / shell)"]
  end

  UI -->|"enqueue input"| INBOX
  INBOX --> STREAM
  STREAM -->|"trigger"| DRIVER
  WAKE -->|"trigger"| DRIVER
  DRIVER -->|"read / append"| LOG
  DRIVER --> HOOKS
  DRIVER -->|"request"| MODEL
  DRIVER -->|"dispatch"| TOOLS
  TOOLS -->|"results"| S3
  TOOLS -->|"append events"| LOG
  DRIVER -->|"next wake-up"| WAKE
  DRIVER --> SANDBOX
  LOG --> STREAM
  LOG -->|"broadcast"| EB
  EB -->|"session/event"| UI
```

- **State plane** — the append-only log. If it isn't written here, the model
  never saw it.
- **Signal plane** — "something needs work." Queues and streams, deliberately
  disposable.
- **Compute plane** — functions that read the log, do one transition, write the
  log, and exit.

A VM forces all three into one memory space. Serverless lets each plane scale,
fail, and recover independently.

<!-- stepper:overview -->

## TL;DR

- The loop is `next_step(log, inbox) -> action`. It is a **pure function** of
  the log plus pending input.
- The loop's memory is **DynamoDB**, not RAM. A Lambda invocation reads the
  log, advances the state machine one step, appends events, and dies.
- The driver is **re-entrant**: every completion enqueues the next wake-up, so
  the loop is advanced by events, not by a thread.
- "Model-visible means logged" becomes a **DynamoDB conditional write** — you
  write the request *before* calling the model, and abort on conflict.
- The one part that genuinely wants a VM — filesystem/shell sandboxing — is a
  **swappable seam**, not the loop core. Point it at Fargate; the loop never
  notices.

> **The comfort zone.** If your harness loops around *decisions, API requests,
> and light data crunching* — query a table, join a few small tables, transform
> a document in memory — this setup is **more than enough**. You need no Step
> Functions, no Fargate, no VM for that. Lambda, DynamoDB, SQS, and S3 cover it
> with room to spare. The trade-offs only bite when you leave this zone.

## Contents

1. [The loop, distilled](docs/01-the-loop.md) — why it's just a state machine + a log.
2. [Mapping to AWS](docs/02-aws-mapping.md) — service mapping and the reference architecture.
3. [The durable state plane](docs/03-durable-state.md) — the session log in DynamoDB and the invariants it enforces.
4. [The driver, without a VM](docs/04-the-driver.md) — the re-entrant Lambda and claim semantics.
5. [Tools and the sandbox boundary](docs/05-tools-and-sandbox.md) — tool execution, S3 results, and the Fargate seam.
6. [Where serverless strains](docs/06-tradeoffs.md) — an honest boundary, failure modes, and when to reconsider.

## How to read this guide

Read it in order. Each page ends with an **"AWS takeaway"** that restates the
idea in the language of the services you already know.

The diagrams are [Mermaid](https://mermaid.js.org/) and render natively on
GitHub — no build step. If you want them locally, any Mermaid renderer works.

A static HTML version of this guide lives in `site/` — build it with
`npm run build:site`, then open `site/index.html` (or `site/tour.html` for the
animated loop, drawn with real AWS service icons).

> **Scope note:** this guide is about the *harness* — the loop that decides
> what to say and when to call tools. It is **not** about model inference,
> RAG indexing, vector stores, or training. Those are separate, and mostly
> already serverless on AWS.
