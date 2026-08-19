import { expect, test } from "vitest";
import { RUNTIME_VERSION } from "./index.js";

test("runtime package loads", () => {
  expect(RUNTIME_VERSION).toBe("0.0.0");
});
