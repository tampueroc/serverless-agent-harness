# 2. Mapping to AWS

Here is the concept-to-service mapping, then the reference architecture that
ties it together.

## The mapping table

| Harness concept | AWS service | Why it fits |
|---|---|---|
| **Session log** (append-only `session/event`) | **DynamoDB** | Composite key `(sessionId, seq#)`. Append-only is enforced with conditional writes. |
| **Inbox** (queued, claimable work) | **DynamoDB + SQS** | The *queue* is a wake-up signal; the *claim* is a conditional write. SQS alone can't express reject/enter semantics. |
| **Broadcast** (`session/event` to listeners) | **DynamoDB Streams → EventBridge** | Every log append is a stream record; fan out to N consumers without coupling. |
| **Driver loop** (turn/step state machine) | **Lambda (re-entrant)** | One invocation = one transition of the state machine. State lives in DynamoDB, not RAM. |
| **Hook waterfalls** (`pre-step`, `request`, `stream`) | **Lambda** | An ordered plugin list iterated in one function; `next()` = pass the accumulator to the next handler. |
| **Tool execution** (pre → concurrent → post) | **SQS + Lambda** | Ordered pre/post wraps concurrent workers; DLQ for failures. |
| **Tool results / files / large chunks** | **S3** | DynamoDB stores metadata + pointer; S3 stores bytes. |
| **Streaming chunks** (`assistant/chunk*`) | **Lambda response streaming / WebSocket API** | Chunked responses over WebSocket, or Lambda streaming responses. |
| **Live status** (`agent/status`) | **DynamoDB + WebSocket** | A "live state" table broadcast over the socket. |
| **Filesystem / shell / subprocess** | **Fargate / ECS** | The *one* seam that doesn't fit Lambda. See [doc 5](05-tools-and-sandbox.md). |

## The reference architecture

Same three planes as the README, now with the concrete data flow annotated:

```mermaid
flowchart TB
  U["SDK / UI"] -->|"1. enqueue input"| INBOX[("DynamoDB — Inbox")]
  INBOX --> STREAM["DynamoDB Streams"]
  STREAM -->|"2. wake-up"| DRIVER["Lambda — Driver"]
  WAKE[("SQS — Wake queue")] -->|"2b. wake-up"| DRIVER
  DRIVER -->|"3. claim (conditional write)"| INBOX
  DRIVER -->|"4. read / append"| LOG[("DynamoDB — Session log")]
  DRIVER -->|"5. request (streaming)"| MODEL["LLM provider"]
  DRIVER -->|"6. dispatch"| TQ[("SQS — Tool queue")]
  TQ --> TW["Lambda — Tool workers"]
  TW -->|"7. results"| S3[("S3 — Artifacts")]
  TW -->|"8. append events"| LOG
  DRIVER -->|"9. next wake-up"| WAKE
  LOG --> STREAM
  LOG --> EB["EventBridge"]
  EB -->|"session/event"| U
```

### How one step flows through it

1. A client enqueues a message into the **inbox** (DynamoDB).
2. A stream record (or an explicit SQS wake-up) triggers the **driver** Lambda.
3. The driver **claims** the input — a conditional write that only succeeds if
   the message is still `pending`.
4. The driver **assembles** the prompt (system sections + tool schemas) and
   runs the **pre-step** hook, which may reject or rewrite the input.
5. The driver **appends** `user/message` and **reads the log** to derive model
   history.
6. The driver **calls the model** (streaming chunks back as they arrive).
7. If the model requests tools, the driver **dispatches** them to a tool queue.
8. Tool workers run, writing large results to **S3**.
9. Tool workers **append** `tool/result` events to the log.
10. The driver **enqueues the next wake-up** and exits. It holds nothing.

### What to notice

- **Every arrow into the log is an append.** No updates, no overwrites. The log
  is append-only, and that's the point.
- **The driver never talks to clients directly.** Clients listen to the log's
  broadcast. The driver only reads and writes state.
- **The driver is triggered, not resident.** It runs because a queue told it to,
  and it stops when its one transition is done.

### AWS takeaway

> This is a standard event-driven serverless topology — the kind you'd build
> for any async job pipeline. The only thing that makes it an *agent harness*
> is the content of the events (user messages, assistant chunks, tool calls)
> and the rule that the log is the sole source of what the model sees.
