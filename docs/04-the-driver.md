# 4. The driver, without a VM

This is the page where the thesis lives or dies. The driver is the loop's
conductor: it claims input, assembles context, calls the model, dispatches
tools, and decides what's next. On a VM it's a `while` loop with a socket. Here
it's a **re-entrant Lambda**.

## Re-entrancy: the loop is advanced by events, not a thread

A re-entrant function is one that can be called again safely, with no reliance
on state from the previous call. That's exactly what the driver is:

```mermaid
sequenceDiagram
  participant U as User/SDK
  participant Q as SQS (wake)
  participant D as Lambda Driver
  participant L as DynamoDB (log)
  participant M as LLM
  participant T as Tool workers

  U->>L: enqueue input (inbox)
  L-->>Q: enqueue wake-up
  Q->>D: trigger — "something to do"
  D->>L: claim input (conditional write)
  D->>L: append step/start + user/message
  D->>M: model request (streaming chunks)
  M-->>D: chunks
  D->>L: append assistant/message
  D->>T: dispatch tools
  T->>L: append tool/result (+ S3)
  D->>Q: enqueue next wake-up
  Note over D: exit — holds nothing
  Q->>D: trigger — "tool results done"
  D->>L: append step/end
```

Each invocation does **one transition**, writes the outcome, schedules the next
wake-up, and exits. The driver's memory between invocations is the log — not a
local variable.

<!-- stepper:reentrant -->

## `next_step` is a pure function

The driver's decision logic is literally:

```python
def next_step(log, inbox):
    if pending_tools(log):          return dispatch_tools(log)
    if inbox.has_pending():         return claim_and_assemble(inbox, log)
    return None                     # idle — turn ends
```

A pure function of two inputs. Pure functions are trivially testable,
trivially resumable, and trivially parallelizable. The VM version buries this
function inside a process's control flow; the serverless version makes it *the
only* thing that runs.

## Wake-ups: the signal plane

Something has to invoke the driver. Two triggers, both disposable:

1. **SQS queue** — an explicit "there's work" message, enqueued by clients, tool
   workers, or the driver itself (to re-enter after a tool finishes).
2. **DynamoDB Streams** — a log/inbox append fires a stream record, which can
   trigger the driver directly.

```mermaid
flowchart LR
  CLIENT["client enqueues"] --> WAKE[("SQS wake queue")]
  TOOL["tool finishes"] --> WAKE
  DRIVER["driver re-enters"] --> WAKE
  WAKE -->|"trigger"| L["Lambda Driver"]
  LOG[("log / inbox")] -->|"stream record"| L
```

If the queue is empty, the driver simply isn't running. **Idle is free** — there
is no VM burning money waiting for the next message.

## Claim semantics: SQS alone isn't enough

A naive approach uses SQS directly as the inbox. It almost works, but the
agent loop needs three-phase claim semantics that SQS doesn't provide:

| Need | SQS gives you | What the loop needs |
|---|---|---|
| "there's work" | ✅ message visible | ✅ same |
| "hide it while I work" | ✅ visibility timeout | ✅ same |
| "authoritatively reject or rewrite before the model sees it" | ❌ no such thing | ✅ `pre-step` decides |

The harness's `pre-step` hook can *reject* input (turn closes, no step spent) or
*rewrite* it (injected context, steering). SQS's only notion is "hide, then
re-deliver."

So the inbox lives in **DynamoDB**, and SQS is demoted to a wake-up signal:

```
claim(messageId):
  UpdateItem(inbox[messageId])
    SET status = "claimed"
    ConditionExpression: status = "pending"
  -> success = we own it (then pre-step may reject/enter)
  -> failure = someone else claimed it
```

The authoritative reject/enter decision is a **conditional write**, which is
atomic and observable — exactly the semantics SQS lacks.

## Hooks as a waterfall in one function

The harness composes `pre-step`, `request`, and `stream` as *waterfalls*:
ordered listeners that each call `next()` to delegate to the next.

In Lambda this is just an ordered list iterated inside one invocation:

```python
def waterfall(ctx, handlers, initial):
    acc = initial
    for h in handlers:
        acc = h(acc)          # each handler may rewrite or reject
        if acc.rejected:
            return acc
    return acc
```

One function, zero infrastructure. The "plugin system" is a configuration row
listing handler ARNs, not a process-local registry. If a plugin needs to be
replaced, you point the list at a different ARN — no redeploy of the loop.

## When Step Functions is the right alternative

Everything above assumes a **re-entrant Lambda** as the driver. There's a
respectable alternative: express the turn/step state machine directly as an
**AWS Step Functions** workflow.

| | Re-entrant Lambda | Step Functions |
|---|---|---|
| Loop host | SQS + DynamoDB | the workflow state |
| State | the log | the execution + the log |
| Best for | high-volume, uniform steps | complex branching, retries, observability |
| Long model calls | async polling needed | built-in wait/timers |
| Mental model | "events + log" | "state machine" |

Both are serverless. Both satisfy the thesis. The re-entrant Lambda is the
more radical claim (no workflow engine either); Step Functions is the more
operationally comfortable one. The guide shows the Lambda version because it
proves the strongest form of the argument — if the loop is just a log and a
function, there's nothing left that *could* need a VM.

### AWS takeaway

> You've already built "SQS + Lambda + DynamoDB" pipelines a hundred times. The
> driver is that pipeline, with one extra discipline: every invocation ends by
> writing the next event and enqueuing the next wake-up. The loop is a
> convention, not a process. No resident anything — no VM, no `while true`, no
> socket — just a function of the log.
