# @appport/capability-graph

The AppWorks capability graph (`appworks.capability-graph/3`, reads `/1` and `/2`; [spec](../../spec/capability-graph-1.md)): one durable,
evidence-backed representation of an application's operations, capabilities and relationships. It is built deterministically
from an assessment, extractions of the same revision, and citation-checked findings. Private; executes nothing, calls no
model, grants no authority.

```sh
appworks-graph build --assessment memos-assessment.json --repo ../memos \
  --extraction extractions/memos-reactions/revisions/2/extraction.json \
  --findings extractions/memos-reactions/findings/e0ce856.json --output memos-graph.json
appworks-graph explain memos-graph.json "capability:org.appworks.contracts.memos/memos.reactions.list@1"
appworks-graph impact memos-graph.json --repo ../memos          # what a source change touches
appworks-graph build ... --previous memos-graph.json             # successor: re-validates earlier findings
appworks-graph build ... --data-model data-model.json            # add the data layer (appworks.data-model/1)
appworks-graph data memos-graph.json memo                        # references, readers/writers, cascade prediction
```

```ts
import { buildGraph, explain, impact } from "@appport/capability-graph";
const graph = buildGraph({ assessment, repo, extractions, findings });
```

Tests: `test/graph.test.ts` (fixture, always), `test/memos-graph.test.ts` (`APPWORKS_MEMOS_REPO`, the real Memos at `e0ce856`,
checked out detached).
