# Asynchronous work in Memos

Phase 4 of the behavior-completeness work. It covers work that one operation starts and that finishes outside the
operation's own request: background goroutines, queues, events, scheduled work and webhooks.

**Sources.**

- Analyzer: `tools/go-program`, run on Memos `e0ce8569589b2eccafd13e262ea3e320251858f2` for the five pre-registered
  entries.
- From its output:
  - the `async` inventory (17 sites);
  - each effect's `async` field, which says how the effect was reached across an asynchronous boundary;
  - the `channel-send` and `goroutine` effects.

**Status labels.**

- **Inferred:** what the analyzer reports.
- **Read:** checked in the source by hand.
- **Observed:** none of this was run.

Durability is never taken from a name. "In-process" below means the analyzer found that the hand-off is a Go channel or
goroutine. Reading the source confirmed that nothing persists the value first.

## What the analyzer reports

For every package-level channel the program creates, the `async` inventory lists:

- the buffer size;
- the functions that send on it and receive from it;
- the sends that drop the value when the buffer is full (a `select` with a `default` branch);
- the storage it implies.

For every `go` statement, it lists the function started.

An effect reached through such a hand-off carries `async: {via, at}`. Example: the webhook's HTTP request carries
`via: channel …asyncPostQueue, at: internal/webhook/webhook.go:210`. The analyzer follows a value sent on a channel to
the receivers of that channel, the same way it follows a call. So the worker's effects appear on the operation that
enqueued the work, marked as asynchronous.

The analyzer does **not** report:

- the number of workers started (a loop count);
- retries;
- what happens to a returned error;
- whether a context or deadline crosses the boundary.

The tables below fill these in from the source; they are marked *read*.

## Per hand-off

### 1. Webhook delivery: `internal/webhook.asyncPostQueue`

| question | answer | status |
|---|---|---|
| what schedules it | `dispatchMemoRelatedWebhook` → `PostAsync` (`webhook.go:210`), once for each webhook configured by the memo's creator; reached from CreateMemo (`memo_service.go:74`) and DeleteMemo (`:551`) | inferred (path) |
| when | after the store call that writes the memo has returned: CreateMemo after `createMemoWithMutation`, DeleteMemo after `DeleteMemoWithPolicy`; DeleteMemo only when the actor could read the memo before deletion | read |
| data passed | a `*webhook.Request`: destination URL, label (activity type), the webhook's signing secret, and a payload with the memo converted for the API and its creator's name | read |
| identity retained | none: no `context.Context`, no principal. The payload names the memo's creator, not the actor. | read |
| what the worker does | `Post`: marshal, sign (HMAC-SHA256 when a secret is set), one `http.Client.Do` on `safeClient` (timeout; the dialer rejects private and reserved addresses); no database access | inferred (network effect at `webhook.go:173`), read (details) |
| queue | buffered channel, 128; full → dropped with a warning log | inferred (`buffer: 128`, `dropOnFull`) |
| workers | 4 goroutines started in `init` | read (not reported) |
| retry | none: one attempt; the error is logged | read |
| idempotency | a new `webhook-id` (`msg_` + UUID) per attempt; with no retry, each event is sent at most once | read |
| failure | logged (`slog.Warn`); the operation has already returned success | read |
| durability | none: in-process channel; queued deliveries are lost if the process stops | inferred (storage), read |

### 2. Notification email: `internal/email.asyncEmailQueue`

| question | answer | status |
|---|---|---|
| what schedules it | CreateMemo → `dispatchMemoMentionNotificationsBestEffort` → `createInboxWithEmailNotification` → `EmailDispatcher.DispatchInboxEmail` → `SendAsync` (`email.go:56`) | inferred (path) |
| when | after `CreateInbox` returns, once for each newly mentioned user not skipped by `shouldSkipMentionInbox` (the mention context must be accessible to them); only when the instance's email setting is enabled and valid | read (the guards at `core/notification/email.go:41`, `:46`, `:50` are reported) |
| how the call is bound | `d.sender(config, message)` calls a stored function. It is `email.SendAsync` because `NotificationEmailSender` is `nil` in `server/api/api.go:109`. | inferred (path), read |
| data passed | SMTP configuration from the instance setting, including its credentials, and the message (recipient, subject, body) | read |
| identity retained | none: no context; the recipient address is data | read |
| what the worker does | `Send` → `Client.Send`: an SMTP session over TLS, STARTTLS or plain | inferred (network effects in `internal/email/client.go`) |
| queue | buffered channel, 128; full → dropped with a warning log | inferred |
| workers | 2 | read |
| retry / failure | none; logged with the first recipient | read |
| durability | none; in-process | inferred, read |

The `tls.DialWithDialer` call at `client.go:120` (the SSL path) is now reported as a network effect. Before this phase,
it was missing from the analyzer's network rule (fixture `api/probe.go`).

### 3. Live update events: `SSEHub.publish`

| question | answer | status |
|---|---|---|
| what schedules it | `publishMemoChanged` / `publishSpaceChanged` in all five entries (`sse_hub.go:96`) | inferred (channel-send effect) |
| data passed | a fixed frame naming the kind of change; no subject, no record, no identity | read |
| delivery | one buffered channel per connected client; a non-blocking send; slow clients are disconnected, so they reconnect and resynchronize | read |
| durability | none, by design: the event tells clients to refetch | read |

The analyzer reports the send as an effect. It does not list it in the `async` inventory, which covers only channels
held in package variables; these channels are per client.

### 4. Goroutines started elsewhere

The analyzer's inventory also lists these goroutines. None is on a path from the five entries:

| site | what it does | identity | status |
|---|---|---|---|
| `server/auth/authenticator.go:208` `recordPATUsage` | updates a personal access token's last-used time with `context.Background()`; the error is logged | the user id and token id are passed as values; the request context is not | read |
| `server/api/upload_session.go:106` | a one-minute ticker that expires upload sessions | none | read |
| `store/cache/cache.go:83` | cache cleanup loop | none | read |
| `server/server.go:145`, `proto/gen/api/*.pb.gw.go` | server and gateway lifecycle | none | read |

`recordPATUsage` runs in the authenticator on every PAT-authenticated request, so it does run alongside these entries.
It is not on their paths because the entries start at the API method; the middleware chain before it is not part of
the entry.

## What this means for the five operations

- **The reaction and invitation entries** (DeclineSpaceInvitation, DeleteMemoReaction, UpsertMemoReaction) start only
  the SSE event.
- **CreateMemo** can also queue one webhook per creator webhook and one email per mentioned user with an inbox entry.
- **DeleteMemo** can also queue one webhook per creator webhook, only when the actor could read the memo.
- **Separate inbox writes.** CreateMemo's mention inbox rows are separate writes after the memo's own write. If one
  fails, the loop stops and the error is logged; the memo and any inbox rows already written stay, and the request
  still succeeds (`dispatchMemoMentionNotificationsBestEffort`; read, not observed).
- **Ordering.** All of this work is queued after the database write has returned. A failed delivery does not change the
  operation's result or its database state. A process stop loses whatever is still queued.
- **Silent loss.** No queue is persisted and nothing is retried. Memos has no record that a delivery was dropped or
  failed, other than a log line.

## Limits

- The analyzer reports neither worker counts nor retry or error handling; the tables take these from the source.
- A failure of the queued work is not traced into the operation, because Memos does not report it back.
- Nothing here was observed. A runtime check would drop deliveries by filling the 128-slot buffer, or stop the process
  with deliveries queued. That needs an approved execution plan, like the Phase 5 experiments, and has not been run.
