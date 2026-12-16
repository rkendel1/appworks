import { beforeEach, describe, expect, test } from "vitest";
import { before } from "./utils";
beforeEach(before());
describe("Suite", () => { test("adds", () => { expect(1 + 2).toBe(3); }); });
