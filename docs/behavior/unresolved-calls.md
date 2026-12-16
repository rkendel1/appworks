# Unresolved calls in Memos: what they are and which ones matter

Phase 3 of the behavior-completeness work. The data comes from the Go analyzer (`tools/go-program`, `appworks-go-program@1`)
run on Memos `e0ce8569589b2eccafd13e262ea3e320251858f2` for the five pre-registered entries in
`evaluation/registered.json`. The classified inventory is in `evidence/memos-calls.json`, which `calls.mjs` produces
deterministically from the analyzer output:

```
node docs/behavior/calls.mjs <go-program.json> <memos checkout>   # the checkout path is stripped from locations
```

Status of every statement here: **inferred** from static analysis, unless it says *read* (I checked it in the source by
hand). Nothing here was observed at runtime.

## What the old count measured, and what replaced it

`docs/data/operation-effects.md` reports 9448 unresolved calls for Memos, summed over 98 operations. That count came from
the tree-sitter assessment. It does not type-check Go, so it could not tell three things apart:

- a call to an external library (`strings.TrimSpace`);
- an interface call it could not dispatch;
- a call through a function value.

Each of those counted as unresolved. Per operation, for the five evaluated entries:

| entry | old "unresolved" | calls on the analyzer's call strings | external | no target found | no target, on a path to an effect |
|---|---:|---:|---:|---:|---:|
| DeclineSpaceInvitation | 110 | 363 | 245 | 11 | 7 |
| DeleteMemoReaction | 74 | 873 | 541 | 9 | 4 |
| UpsertMemoReaction | 108 | 1064 | 648 | 15 | 8 |
| CreateMemo | 378 | 2222 | 1342 | 54 | 28 |
| DeleteMemo | 273 | 1700 | 1015 | 33 | 13 |

The two counts are not comparable as better and worse:

- **More calls.** The analyzer follows calls the old tool missed: interface dispatch through VTA, closures and callbacks
  bound on the call string, and generic instantiations.
- **External calls.** External calls are now a separate category. The analyzer classifies them; it does not leave them
  unresolved.
- **No target found.** Only these are genuinely unresolved: an interface call with no implementation in the program,
  or a call through a function value the analyzer could not bind.

Across the whole module, the analyzer's unresolved inventory has 1819 call sites:

- 1745 are external: data 383, network 25, filesystem 2, logging 49, none known 1175, unknown 111;
- 74 have no target: data 40, network 2, unknown 32.

## The classification

Each call gets one class:

- **data:** `database/sql` and its drivers. An interface call also counts as data when every implementation of the
  interface in the program is a `database/sql` type. In Memos, 40 such sites have no single target:
  - the store drivers' own interfaces: `sqlite.dbExecutor` (19), `memoUpdateExecer` (5 across three drivers),
    `*ReactionUpsertQuerier` (2) and `mysqlRowScanner` (1);
  - `sql.Result.RowsAffected` / `LastInsertId` (13).
- **network:** `net`, `net/http`, `net/smtp`, and `crypto/tls` dials. An interface call is classed by its interface's
  package, so a call on a `net.Conn` counts as network.
- **filesystem:** `os` file operations.
- **logging:** `log`, `log/slog`.
- **none known:** packages whose functions have no effect outside the process. Examples: `strings`, `strconv`,
  `errors`, `fmt.Sprintf`, `sort`, `time` arithmetic, protobuf accessors.
- **unknown:** everything else.

"None known" is a statement about the package, from a fixed list in `classOf`. It is not a claim about the specific call.
Per the work order's constraint, an unknown call is never read as having no effects.

The classes the work order names map as follows:

- **authorization/identity:** no separate class. Identity enters only through `context.Context.Value`, which the
  analyzer follows as a principal source (`server/auth/context.go:33`).
- **async:** not a call class. Goroutines and channel sends are effects, listed in the analyzer's `async` inventory (see
  the async report).
- **lifecycle:** no Memos call on an effect path needed one.

## Which calls matter

A call matters if it sits in a function on the path from an entry to one of its effects, and its class is anything but
none-known or logging. Here is that set, entry by entry, from `evidence/memos-calls.json`.

**DeclineSpaceInvitation, DeleteMemoReaction, UpsertMemoReaction.** Every call that matters is class `data`. These are
the `database/sql` calls of the three store drivers: `ExecContext`, `QueryRowContext`, `Rows.Scan` and `Tx.Commit`, plus
the driver interfaces above, which are implemented by `*sql.DB` / `*sql.Tx`. The analyzer already reports each statement they execute as an SQL effect,
with its executor (`db` or `tx`). Nothing unresolved sits between these entries and an effect that the analyzer has not
otherwise reported.

**CreateMemo and DeleteMemo.** Besides the data calls, there are three groups.

1. **Email delivery** (`internal/email/client.go`). These are network calls:
   - `net.Dialer.Dial`, `tls.DialWithDialer`;
   - `smtp.NewClient`, `StartTLS`, `Auth`, `Mail`, `Rcpt`, `Data`, `Quit`;
   - `net.Conn.Close` and `SetDeadline`, which are unresolved interface calls classed by their package.

   Three calls remain unknown:
   - `io.WriteCloser.Write` and `Close` (`:164`, `:168`), on the writer that `smtp.Client.Data` returns. Read: this is
     the message body going to the SMTP server, so in effect it is network.
   - `tls.Conn.Close` / `SetDeadline` (`:124`, `:125`), on the connection.

   The analyzer reports the enclosing function as a network effect, so the unknown calls add no undiscovered
   destination.
2. **Webhook delivery** (`internal/webhook/webhook.go` `Post`). `http.Client.Do` (`:173`) is the network effect and is
   reported as one. The unknown calls are:
   - request construction: `http.NewRequest`, `Header.Set`;
   - the signature: `hash.Hash.Write` / `Sum` on an HMAC;
   - a `uuid.NewV4` request id;
   - `io.ReadCloser.Close` on the response body.

   Read: none of these touch anything outside the process except the response body close, which belongs to the same
   HTTP exchange.
3. **Attachment storage cleanup** (`store/attachment.go:280`, `:396`, DeleteMemo only). These are `os.Remove` calls
   (filesystem) and `os.IsNotExist` (unknown; read: a pure error test). The files removed are attachment blobs on local
   storage, and the path comes from the attachment row the operation loaded.

Both email and webhook delivery run on in-process queues, not on the request's goroutine. That asynchronous structure is
covered in the async report. The relevant point here: the unresolved and unknown calls on these entries' effect paths do
not hide an unreported effect destination. They are the inside of network effects the analyzer already reports.

### No-target calls off the effect paths

The remaining no-target calls on these entries are off every effect path:

- **goldmark parser interfaces** (`markdown/link_reference.go`, `markdown/markdown.go`). Implementations are inside
  goldmark. Read: in-memory parsing of the memo content.
- **`filter/engine.go:68` `e.nowFunc()`**, **`internal/ratelimit/ratelimit.go:237` `l.now()`** and
  **`filter/schema.go:267`**. These are calls through stored function values, which the analyzer does not bind. Read:
  the two clocks are `time.Now` in production (`filter/engine.go:38`; `ratelimit` `WithClock` is an option for tests).
- **`server/auth/context.go:33` `ctx.Value(UserIDContextKey)`**. This interface call has no target, but the analyzer
  handles it separately as the principal source: values read with that key are reported with origin `principal`.
- **`store/cache/cache.go:140`, `:305` `c.config.OnEviction(...)`**, also a stored function value. Read: the only
  production configuration sets `OnEviction: nil` (`store/store.go:54`), and both call sites check for nil first. So on
  Memos at this revision the call never runs.
- **`context.Context.Value`** in `store/attachment.go:403`. Read: this is a failpoint lookup,
  `shouldFailDeleteAttachmentStorage`. The key is unexported, and in this revision only tests set it.

The three "read" conclusions above are manual. The analyzer reports these calls as unknown and does not claim more.

### Unknown external packages in the module

These are the module-wide unknown calls, by package:

| package | calls |
|---|---:|
| `google.golang.org/genproto/.../expr/v1alpha1` | 35 |
| `github.com/google/cel-go/cel` | 33 |
| `github.com/yuin/goldmark/{ast,text,util}` | 17 |
| `google.golang.org/grpc/internal/status` | 6 |
| `net/http` | 5 |
| `sync/atomic` | 5 |
| others (1–2 each) | 10 |

These calls are expression compilation (the memo filter language), markdown AST handling, gRPC status construction and
atomics. None appears on a path to an effect of the five entries. They are left unknown, not reclassified, because the
analyzer does not inspect those packages' bodies, and a package name is not evidence of having no effects.

## Limits

- The classification is by package and by the implementations present in the program. A data-class interface call is
  data because every implementation the analyzer found is a `database/sql` type. A plugin loaded at runtime would not
  be seen.
- "On an effect path" means the call is in a function that appears on some effect's call path. A call that matters in
  another way is not included, for example one that changes a value later passed to an effect. Value flow into effects
  is reported separately, as the origins of each effect's arguments.
- The analyzer does not bind calls through stored function values (struct fields of function type). That is why five
  calls listed above stay unresolved, although reading the source shows what they do here.
- Only the five pre-registered entries were analyzed. Memos has 98 operations in the data contract. The module-wide
  inventory counts every external or unresolved call the analyzer met while exploring those five, not every call in
  Memos.
