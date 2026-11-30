import { describe, expect, it } from "@effect/vitest";
import type { HarnessMcpServerConfig, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import {
  harnessMcpToolAllowed,
  selectHarnessMcpServers,
  validateHarnessMcpServer,
} from "./harnessMcp.ts";

const server = (overrides: Partial<HarnessMcpServerConfig> = {}): HarnessMcpServerConfig => ({
  name: "Example",
  enabled: true,
  transport: "http",
  url: "https://mcp.example.org/mcp",
  command: "",
  args: [],
  cwd: "",
  providerInstanceIds: ["claudeAgent" as ProviderInstanceId],
  projectIds: ["alpha" as ProjectId],
  allowedTools: [],
  ...overrides,
});

describe("shared MCP provider routing", () => {
  it("does not expose disabled, unauthorized, conflicting, or unsafe servers", () => {
    const registry = {
      allowed: server(),
      disabled: server({ enabled: false }),
      "t3-code": server(),
      otherProject: server({ projectIds: ["beta" as ProjectId] }),
      otherProvider: server({ providerInstanceIds: ["codex" as ProviderInstanceId] }),
      insecure: server({ url: "http://public.example.org/mcp" }),
      malformed: server({ url: "invalid" }),
      local: server({ url: "http://127.0.0.1:8765/mcp" }),
    };
    expect(
      Object.keys(
        selectHarnessMcpServers(
          registry,
          "claudeAgent" as ProviderInstanceId,
          "alpha" as ProjectId,
        ),
      ),
    ).toEqual(["allowed", "local"]);
    expect(
      Object.keys(
        selectHarnessMcpServers(registry, "claudeAgent" as ProviderInstanceId, "beta" as ProjectId),
      ),
    ).toEqual(["otherProject"]);
  });

  it("keeps an allowlisted server for every selected provider", () => {
    const registry = {
      claude: server({
        allowedTools: ["search"],
        providerInstanceIds: ["claudeAgent", "codex", "cursor", "opencode"] as ProviderInstanceId[],
      }),
    };
    for (const provider of ["claudeAgent", "codex", "cursor", "opencode"] as ProviderInstanceId[]) {
      expect(
        Object.keys(selectHarnessMcpServers(registry, provider, "alpha" as ProjectId)),
      ).toEqual(["claude"]);
    }
  });

  it("refuses inline credentials and invalid stdio arguments before routing", () => {
    const registry = {
      clean: server({ url: "https://mcp.example.org/mcp?tenant=abc" }),
      userinfo: server({ url: "https://user:secret@mcp.example.org/mcp" }),
      tokenQuery: server({ url: "https://mcp.example.org/mcp?access_token=secret" }),
      fragment: server({ url: "https://mcp.example.org/mcp#secret" }),
      unsafeArg: server({
        transport: "stdio",
        url: "",
        command: "npx",
        args: ["--api-key", "secret"],
      }),
      unsafeCwd: server({ transport: "stdio", url: "", command: "npx", cwd: "bad\npath" }),
      bearerHeader: server({
        transport: "stdio",
        url: "",
        command: "npx",
        args: ["--header", "Authorization: Bearer example-token"],
      }),
      headerFlag: server({
        transport: "stdio",
        url: "",
        command: "npx",
        args: ["--header=Content-Type: application/json"],
      }),
      envSecret: server({
        transport: "stdio",
        url: "",
        command: "npx",
        args: ["--env", "MCP_ACCESS_TOKEN=example"],
      }),
      safeArg: server({
        transport: "stdio",
        url: "",
        command: "npx",
        args: ["-y", "@example/mcp-server"],
      }),
    };
    expect(
      Object.keys(
        selectHarnessMcpServers(
          registry,
          "claudeAgent" as ProviderInstanceId,
          "alpha" as ProjectId,
        ),
      ),
    ).toEqual(["clean", "safeArg"]);
    expect(validateHarnessMcpServer("userinfo", registry.userinfo)).toMatch(/credentials/);
    expect(validateHarnessMcpServer("unsafeArg", registry.unsafeArg)).toMatch(/tokens/);
    expect(validateHarnessMcpServer("bearerHeader", registry.bearerHeader)).toMatch(/tokens/);
    expect(validateHarnessMcpServer("headerFlag", registry.headerFlag)).toMatch(/headers/);
    expect(validateHarnessMcpServer("envSecret", registry.envSecret)).toMatch(/credential/);
  });

  it("keeps MCP sign-in to HTTP servers with a known method", () => {
    expect(validateHarnessMcpServer("signedIn", server({ auth: { kind: "upstream-oauth" } }))).toBe(
      null,
    );
    expect(
      validateHarnessMcpServer(
        "stdioSignedIn",
        server({ transport: "stdio", command: "bun", auth: { kind: "upstream-oauth" } }),
      ),
    ).toMatch(/HTTP/);
    expect(
      validateHarnessMcpServer("unknownMethod", {
        ...server(),
        auth: { kind: "client-credentials" },
      } as unknown as ReturnType<typeof server>),
    ).toMatch(/sign-in method/i);
    // A server without sign-in keeps the old behaviour and stays valid.
    expect(validateHarnessMcpServer("plain", server())).toBe(null);
  });

  it("matches an allowlist exactly and treats an empty list as every tool", () => {
    expect(harnessMcpToolAllowed(server(), "anything")).toBe(true);
    const limited = server({ allowedTools: ["search", "read_file"] });
    expect(harnessMcpToolAllowed(limited, "search")).toBe(true);
    expect(harnessMcpToolAllowed(limited, "read_file")).toBe(true);
    expect(harnessMcpToolAllowed(limited, "Search")).toBe(false);
    expect(harnessMcpToolAllowed(limited, "search_extra")).toBe(false);
    expect(harnessMcpToolAllowed(limited, "sear")).toBe(false);
    expect(harnessMcpToolAllowed(limited, "")).toBe(false);
  });
});
