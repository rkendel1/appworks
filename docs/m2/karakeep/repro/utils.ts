import { vi } from "vitest";
const mocks = vi.hoisted(() => ({
  one: vi.fn(),
  two: vi.fn(),
}));
export function before() {
  return async () => {
    vi.mock("./a", async (original) => {
      const mod = (await original()) as typeof import("./a");
      return { ...mod, extra: mocks.one };
    });
  };
}
export type T = { x: number };
