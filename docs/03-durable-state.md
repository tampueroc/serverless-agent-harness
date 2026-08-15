# 3. The durable state plane

The state plane is the heart of the argument. Get this right and the rest of
the guide follows; get it wrong and the loop becomes a distributed hazard.

## The session log is the source of truth

Everything the model sees, and everything the model said, is an **event**
appended to a log. There are no other stores of "what happened."

```
SessionEvent:
  sessionId   — partition key
  seq         — sort key (monotonic per session)
  type        — user/message | assistant/message | assistant/chunk
              | tool/call | tool/result | turn/start | turn/end | step/* ...
  payload     — the content
  sourceSeqs  — the seq numbers this event was derived from
```

DynamoDB gives us exactly the properties we need:

- **Append-only** — enforced by the app: you only ever `PutItem` with a new,
  strictly increasing `seq`. There is no update path in the write API.
- **Ordered** — the sort key preserves per-session order for free.
- **Replayable** — "derive model history" is just a `Query` over the sort key
  with a limit.
- **Durable** — the log survives the compute, by construction.

```mermaid
flowchart LR
  W["write event"] --> C{"conditional write\nnew seq, no conflict"}
  C -->|"ok"| L[("log")]
  C -->|"conflict"| X["abort — invariant violated"]
  L -->|"Query (sessionId, seq range)"| R["derive history"]
```

## The invariant: model-visible means logged

The single most important rule in an agent harness:

> **Anything that reaches a model request must be reconstructable from the log.**

If a message isn't in the log, the model never saw it. If it is in the log, it
can be replayed, audited, resumed, and forked.

On a VM, this is a discipline you *hope* code follows. On AWS, it's a
**conditional write that can fail**:

```
before calling the model:
  PutItem(step/start, seq=N)
    ConditionExpression: attribute_not_exists(seq)
  if the write fails: abort — do not call the model
```

You physically cannot reach the model without first having written the event
that reconstructs the request. This turns a runtime invariant into a storage
guarantee. It's the serverless version of the deepseek-harness rule
"model-visible means logged," and it's *stronger* here because the database
enforces it.

## Broadcasting from the log

Clients (SDKs, UIs) need to observe events as they happen. DynamoDB Streams
turns every append into a record, and EventBridge fans it out:

```mermaid
flowchart LR
  L[("Session log")] -->|"append"| DS["DynamoDB Streams"]
  DS -->|"record per event"| EB["EventBridge"]
  EB --> A["SDK listener"]
  EB --> B["UI / WebSocket"]
  EB --> C["telemetry"]
```

- **One writer, many readers.** The driver is the only writer; everyone else
  subscribes.
- **Replay = re-read.** To rebuild a transcript, you `Query` the table — you
  don't need to have been online for the stream.
- **Events are the API.** Listeners never call the driver for state; they read
  the log.

## S3 for the big stuff

DynamoDB items have a 400 KB limit. Tool results, files, and long content
exceed that. The rule:

- **DynamoDB** stores the event (type, metadata, `sourceSeqs`, timestamps) and
  a pointer to the payload.
- **S3** stores the bytes, versioned and immutable.

```mermaid
flowchart LR
  E["tool/result event"] -->|"metadata + s3 key"| D[("DynamoDB")]
  E -->|"payload bytes"| S[("S3")]
  D -->|"pointer"| S
```

This keeps the log *queryable* (small, structured, fast) while the heavy bytes
live where bytes belong.

## DynamoDB constraints, and how the design responds

"Derive context from the log every step" sounds expensive until you see it
through DynamoDB's limits. The naive version — re-read the *whole* transcript
each step — doesn't survive them. The constraints are exactly what force the
design into its correct shape:

| Constraint | Value | Why it matters here |
|---|---|---|
| **Item size** | 400 KB hard cap | A long `tool/result` or `assistant/message` can't be one event item |
| **Query return** | 1 MB, then paginate | Deriving a long history isn't one cheap call |
| **Read cost** | 1 RCU ≈ 4 KB (strongly consistent) | Re-reading a 100 KB history ≈ 25 RCU *per step* |
| **Per-partition throughput** | ~3 000 RCU/s per partition | One very active session = one hot partition |
| **Consistency** | strong reads supported (2× cost) | You *want* strong reads so the just-appended result is visible |

And the responses:

- **Store pointers, not bytes.** Covered above: big payloads go to S3, the
  event keeps metadata + key, so items stay small and queryable.
- **Bound the window — never derive the whole transcript.** "Derive history"
  is a Query *with a limit* (the last N events, or a summarized prefix). This
  is what the harness's compaction does: once context is too large it is
  summarized, and older events stop being re-read. Cost stays flat instead of
  growing with conversation length.
- **Read the tail strongly, under a single writer.** The driver appends
  `tool/result` (conditional write), re-enters, and strongly reads the tail it
  just wrote — no eventual-consistency race, and the 2× cost applies only to
  the tail you care about.
- **Cache the projection if you need to.** The log stays the source of truth,
  but a warm Lambda execution context — or a small per-turn history item — can
  hold the derived message list and append only the delta. The cache is
  disposable.

Ignored, these bite as 400 KB write errors, paginated multi-query derives and
linearly-growing RCU on long chats, or a throttled hot partition. Honoured,
"re-read the log every step" is really "read a small, bounded, pointer-based
projection" — which is cheap.

```mermaid
flowchart LR
  D[("DynamoDB log — small, bounded")] -->|"Query last N events"| C["derive context"]
  S[("S3 — big payloads")] -->|"resolve pointer when needed"| C
  C -->|"request"| M["LLM"]
```

## Single-writer concurrency

The harness serializes steps within a turn. Serverless has no resident driver to
do that, so we enforce it with **optimistic locking**:

- Each turn has a `turnId` and a monotonically increasing step counter.
- Before the driver performs a transition, it does a conditional write that
  asserts the expected current `seq`.
- If another invocation raced ahead, the conditional write fails and the loser
  re-reads the log and recomputes.

This is exactly how you'd coordinate any distributed job processor. The "driver"
is a *logical* single writer, even though its invocations are ephemeral and
may even run concurrently.

### AWS takeaway

> Model your harness state the way you'd model any event-sourced system on
> DynamoDB: partition by session, order by sequence, append only, and fan out
> with Streams. The agent-specific twist is the invariant — write the request
> *before* the model call, and let a failed conditional write be your safety
> net instead of hoping the code remembers to log.
