import { describe, expect, it } from "vite-plus/test";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";

import { mcpAuthCallbackBaseUrl } from "./mcpAuthOrigin.ts";

const prepared = (tag: string, httpBaseUrl: string) =>
  ({
    target: { _tag: tag },
    httpBaseUrl,
  }) as unknown as Pick<PreparedConnection, "target" | "httpBaseUrl">;

describe("mcpAuthCallbackBaseUrl", () => {
  it("uses the selected environment's own address", () => {
    expect(mcpAuthCallbackBaseUrl(prepared("PrimaryConnectionTarget", "https://box.test/"))).toBe(
      "https://box.test/",
    );
    expect(
      mcpAuthCallbackBaseUrl(prepared("BearerConnectionTarget", "http://localhost:3344/")),
    ).toBe("http://localhost:3344/");
  });

  it("reports no callback address when the browser cannot reach the environment", () => {
    // The sign-in must never fall back to the UI's origin: that callback would not come back here.
    expect(mcpAuthCallbackBaseUrl(prepared("RelayConnectionTarget", "https://relay.test/"))).toBe(
      null,
    );
    expect(mcpAuthCallbackBaseUrl(prepared("SshConnectionTarget", "https://host.test/"))).toBe(
      null,
    );
  });
});
