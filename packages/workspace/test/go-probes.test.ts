import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { goProbes } from "../src/go-probes.js";

const dir = mkdtempSync(join(tmpdir(), "go-probes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(dir, "repo-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
};

const HANDLER = "function:server/api:APIService.DeleteMemo";
const checkout = repo({
  "go.mod": "module example.com/memos\n\ngo 1.27\n",
  "server/api/memo_service.go": "// Package api serves memos.\npackage api\n\nfunc (s *APIService) DeleteMemo() {}\n",
  "server/api/memo_service_test.go": "package api\n\nimport \"testing\"\n\nfunc TestDeleteMemo(t *testing.T) {}\n",
  "server/api/existing_probe_test.go": "package api\n"
});
const PROBE = `// AppWorks probe
package api

import "testing"

func TestAppWorksProbeDeleteCascade(t *testing.T) {
	_, _ = svc.DeleteMemo(ctx, req)
}

func TestAppWorksProbeDeleteRefused(t *testing.T) {
	_, _ = svc.DeleteMemo(ctx, req)
}

func helper(t *testing.T) {}
`;

describe("Go probes", () => {
  it("takes each TestX of a new _test.go file in an existing package that calls the handler", () => {
    const { probes, tests } = goProbes(checkout, HANDLER, [{ path: "server/api/appworks_probe_test.go", text: PROBE }]);
    expect(probes).toHaveLength(1);
    expect(probes[0]!.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(probes[0]!.text).toBe(PROBE);
    expect(tests).toEqual([
      { node: "probe:server/api/appworks_probe_test.go#TestAppWorksProbeDeleteCascade", name: "TestAppWorksProbeDeleteCascade", path: "server/api/appworks_probe_test.go", package: "server/api", origin: "probe" },
      { node: "probe:server/api/appworks_probe_test.go#TestAppWorksProbeDeleteRefused", name: "TestAppWorksProbeDeleteRefused", path: "server/api/appworks_probe_test.go", package: "server/api", origin: "probe" }
    ]);
  });

  it("accepts the external test package of the directory", () => {
    const text = PROBE.replace("package api", "package api_test");
    expect(goProbes(checkout, HANDLER, [{ path: "server/api/appworks_probe_test.go", text }]).tests).toHaveLength(2);
  });

  it("refuses a probe that is not a new _test.go file inside the repository", () => {
    expect(() => goProbes(checkout, HANDLER, [{ path: "server/api/appworks_probe.go", text: PROBE }])).toThrow(/_test\.go/);
    expect(() => goProbes(checkout, HANDLER, [{ path: "../x_test.go", text: PROBE }])).toThrow(/_test\.go path inside/);
    expect(() => goProbes(checkout, HANDLER, [{ path: "/tmp/x_test.go", text: PROBE }])).toThrow(/_test\.go path inside/);
    expect(() => goProbes(checkout, HANDLER, [{ path: "server/api/existing_probe_test.go", text: PROBE }])).toThrow(/never replaces one/);
  });

  it("refuses a probe outside an existing Go package, or of another package", () => {
    expect(() => goProbes(checkout, HANDLER, [{ path: "server/none/appworks_probe_test.go", text: PROBE }])).toThrow(/holds none/);
    expect(() => goProbes(checkout, HANDLER, [{ path: "server/api/appworks_probe_test.go", text: PROBE.replace("package api", "package other") }])).toThrow(/declares package other; server\/api is package api or api_test/);
  });

  it("refuses a probe that does not call the handler or declares no test", () => {
    expect(() => goProbes(checkout, HANDLER, [{ path: "server/api/appworks_probe_test.go", text: PROBE.replaceAll(".DeleteMemo(", ".GetMemo(") }])).toThrow(/does not call/);
    expect(() => goProbes(checkout, HANDLER, [{ path: "server/api/appworks_probe_test.go", text: "package api\n\nfunc helper() { svc.DeleteMemo(ctx) }\n" }])).toThrow(/declares no func TestX/);
  });
});
