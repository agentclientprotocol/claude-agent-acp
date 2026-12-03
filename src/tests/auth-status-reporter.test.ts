import { describe, expect, it, vi } from "vitest";
import { AuthStatusReporter } from "../auth-status-reporter.js";
import { gatewayAuthStatus, notLoggedInAuthStatus } from "../auth-status.js";
import { forgetKnownModels } from "../known-models.js";

vi.mock("../known-models.js", () => ({ forgetKnownModels: vi.fn() }));

function reporter(): AuthStatusReporter {
  return new AuthStatusReporter({
    push: async () => {},
    pushAcp: async () => {},
    logger: { log: () => {}, error: () => {} },
    gatewayLogin: () => false,
    providerOverride: () => false,
  });
}

describe("AuthStatusReporter and the known models", () => {
  it("forgets the known models at a login or a logout, and when the identity changes", () => {
    const status = reporter();

    status.set(notLoggedInAuthStatus());
    status.set(notLoggedInAuthStatus());
    expect(forgetKnownModels).not.toHaveBeenCalled();

    status.set(gatewayAuthStatus("https://gateway.example"));
    expect(forgetKnownModels).toHaveBeenCalledOnce();

    status.changed();
    expect(forgetKnownModels).toHaveBeenCalledTimes(2);
  });
});
