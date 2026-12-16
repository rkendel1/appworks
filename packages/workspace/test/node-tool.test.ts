import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodeTool } from "../src/runner.js";

const dir = mkdtempSync(join(tmpdir(), "node-tool-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const fakeNode = (name: string, version: string) => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\necho v${version}\n`);
  chmodSync(path, 0o755);
  return path;
};
const repo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(dir, "repo-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
};

describe("the node a TypeScript observation runs", () => {
  const n22 = fakeNode("node22", "22.9.0");
  const n24old = fakeNode("node24old", "24.10.0");
  const n24 = fakeNode("node24", "24.22.3");
  const configured = [n22, n24old, n24].join(delimiter);

  it("follows the repository's pin: same major, at or above it", async () => {
    const t = await nodeTool(repo({ ".nvmrc": "24.20.0\n" }), "backend", configured);
    expect(t).toMatchObject({ pin: "24.20.0", pinFile: ".nvmrc", node: { path: n24, version: "24.22.3" } });
  });

  it("prefers the package's own pin, and reads .node-version and a leading v", async () => {
    const t = await nodeTool(repo({ ".nvmrc": "24.20.0", "backend/.node-version": "v22.1" }), "backend", configured);
    expect(t).toMatchObject({ pin: "22.1", pinFile: "backend/.node-version", node: { path: n22 } });
  });

  it("names no node when none satisfies the pin", async () => {
    const t = await nodeTool(repo({ ".nvmrc": "26" }), "", configured);
    expect(t.node).toBeUndefined();
    expect(t.candidates.map((c) => c.version)).toContain("24.22.3");
  });

  it("does not interpret a pin that is not a version number", async () => {
    for (const pin of ["lts/jod", ">=24", "node", "24.x"]) {
      const t = await nodeTool(repo({ ".nvmrc": `${pin}\n` }), "", configured);
      expect(t).toMatchObject({ pin, uninterpreted: true });
      expect(t.node).toBeUndefined();
    }
  });

  it("without a pin, runs the node running AppWorks", async () => {
    const t = await nodeTool(repo({}), "", configured);
    expect(t.pin).toBeUndefined();
    expect(t.node?.path).toBe(process.execPath);
  });
});
