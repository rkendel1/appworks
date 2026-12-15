export * from "./model.js";
export { buildGraph, checkCitation, graphDigest, GraphError, type BuildInput } from "./build.js";
export { explain, impact, summarize, type Explanation, type Impact, type Summary } from "./query.js";
export { main } from "./cli.js";
