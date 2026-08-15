# 1. The loop, distilled

Before mapping anything to AWS, we need to agree on what an agentic loop
*actually is*. Strip away frameworks, plugins, and packaging, and it is
surprisingly small.

## The loop in one function

An agent loop is a function applied repeatedly to a growing log:

```
loop:
  input = inbox.claim_next()          # nothing pending -> stop (turn ends)
  if input is None: return

  ctx   = assemble(input, log)        # prompt + tool schemas + history
  if pre_step(ctx).rejects: return    # rejected: logged, no step — turn closes empty

  step  = call_model(ctx)             # assistant/chunk* -> assistant/message
  log.append(step)

  if step.requests_tools:
    results = run_tools(step.tool_calls)   # ordered pre -> concurrent -> post
    log.append(results)
    goto loop                              # tools owe another request
  goto loop                                # next input
```

Every transition is a function of two things:

1. the **log** (everything that has happened, appended and immutable), and
2. the **inbox** (work that has been requested but not yet claimed).

There is no hidden in-memory state. If you snapshot the log and the inbox, you
can reconstruct exactly where the loop is and resume it from anywhere.

## Step vs turn

Two words you'll see constantly, and they matter:

- **Step** — one model request plus the tools it calls. The smallest unit of work.
- **Turn** — zero or more steps. A turn opens before its first input is claimed
  and closes once nothing is owed (no tools pending, no next input).

```mermaid
flowchart LR
  subgraph TURN["one turn"]
    direction LR
    I[input] --> S1[step 1]
    S1 --> T1["tool calls"]
    T1 --> S2[step 2]
    S2 --> S3[step 3]
  end
  TURN --> DONE[turn ends]
```

The important insight: **a turn can contain zero steps.** If input is claimed
but rejected (or rewritten empty) before the model ever runs, the turn still
closes and *logs the attempt*. Rejections are facts, and facts go in the log.

## The state machine

If the loop is a function over a log, then the loop has a finite, enumerable
set of states. This is the entire argument in one picture:

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Claiming: inbox wake-up
  Claiming --> Idle: rejected / empty (logged)
  Claiming --> Assembling: input claimed
  Assembling --> Requesting: pre-step accepted
  Requesting --> Recording: model returned
  Requesting --> Error: request failed
  Error --> Assembling: retry / compact
  Recording --> Executing: tools requested
  Recording --> Idle: turn done
  Executing --> Assembling: tools owe a request
  Executing --> Idle: turn done
```

That's it. There is no "while true with a socket open" anywhere in the
picture. `Idle` is not a thread parked in `sleep()` — it is simply *the absence
of any wake-up in the queue*.

## Why a VM is an accident, not a requirement

A VM-based harness holds all of this in one process because it's *convenient*:
one memory space means one inbox, one event bus, one log in a variable. But
that convenience is the whole reason such harnesses are hard to run in
production — the loop's state dies with the process.

An agent harness is, at its core, **event sourcing**:

- the **source of truth** is an append-only log,
- the **driver** is a projector that reads the log and decides the next event,
- the **inbox** is just a queue of unclaimed intentions.

None of that needs a persistent process. What needs real compute — model calls
and tool execution — is exactly the part that is naturally stateless.

### AWS takeaway

> If you already model systems as "a stream of events, a projection, and a
> queue of work," then an agent harness is *that*, not a long-running service.
> DynamoDB is the projection, SQS/Streams are the queue, Lambda is the
> projector. The mental model you already have for serverless event processing
> **is** the mental model for an agent loop.
