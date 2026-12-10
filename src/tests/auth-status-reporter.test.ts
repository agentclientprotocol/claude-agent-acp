import { describe, expect, it, vi } from "vitest";
import { AuthStatusReporter } from "../auth-status-reporter.js";
import { gatewayAuthStatus, notLoggedInAuthStatus } from "../auth-status.js";
import { forgetKnownModels } from "../known-models.js";

vi.mock("../known-models.js", () => ({ forgetKnownModels: vi.fn() }));

function reporter(onAccountChange?: () => void): AuthStatusReporter {
  return new AuthStatusReporter({
    push: async () => {},
    pushAcp: async () => {},
    logger: { log: () => {}, error: () => {} },
    gatewayLogin: () => false,
    providerOverride: () => false,
    onAccountChange,
  });
}

describe("AuthStatusReporter and the known models", () => {
  it("forgets the known models at a login or a logout, and both forgets them and reports an account change when the login changes", () => {
    const onAccountChange = vi.fn();
    const status = reporter(onAccountChange);

    status.set(notLoggedInAuthStatus());
    status.set(notLoggedInAuthStatus());
    expect(forgetKnownModels).not.toHaveBeenCalled();
    expect(onAccountChange).not.toHaveBeenCalled();

    status.set(gatewayAuthStatus("https://gateway.example"));
    expect(forgetKnownModels).toHaveBeenCalledOnce();
    expect(onAccountChange).toHaveBeenCalledOnce();

    // A login or a logout that has not changed the identity yet.
    status.changed();
    expect(forgetKnownModels).toHaveBeenCalledTimes(2);
    expect(onAccountChange).toHaveBeenCalledOnce();

    // The CLI probe and a session name the plan of the same login differently.
    const account = (plan: string) => ({
      kind: "account" as const,
      label: "Claude Ultra",
      account: { plan, email: "dev@example.com" },
    });
    status.set(account("Claude Ultra"));
    status.set(account("max"));
    expect(onAccountChange).toHaveBeenCalledTimes(2);
  });
});
