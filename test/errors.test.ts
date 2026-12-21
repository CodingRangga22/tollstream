import { describe, expect, it } from "vitest";
import { explainError } from "../sdk/src/smart-account.js";

describe("explainError", () => {
  it("names the provider-policy rejection codes", () => {
    expect(explainError('{"type":"contract","code":4304}')).toContain("not on the approved list");
    expect(explainError("HostError: Error(Contract, #4305)")).toContain("per-channel cap");
    expect(explainError('x {"type":"contract","code":4308} y')).toContain("not the deposit");
  });
  it("falls back to a short raw excerpt", () => {
    expect(explainError("HostError: Error(Auth, InvalidAction)")).toBe("HostError: Error(Auth, InvalidAction)");
  });
});
