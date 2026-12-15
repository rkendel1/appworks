export * from "./model.js";
export { buildGraph, checkCitation, graphDigest, GraphError, type BuildInput } from "./build.js";
export { diffGraphs, diffLines, explain, explainLines, impact, summarize, type Explanation, type GraphDiff, type Impact, type Summary } from "./query.js";
export { main } from "./cli.js";
