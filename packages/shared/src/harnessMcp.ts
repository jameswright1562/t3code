import type { HarnessMcpServerConfig, ProviderInstanceId, ProjectId } from "@t3tools/contracts";

/** One canonical filter for the host gateway; no implicit global access. */
export type HarnessMcpSelection = Readonly<Record<string, HarnessMcpServerConfig>>;

/** Plaintext MCP settings cannot contain bearer credentials. Keychain-backed
 * authentication is a separate feature and must use opaque secret references.
 */
export function validateHarnessMcpServer(
  id: string,
  server: HarnessMcpServerConfig,
): string | null {
  if (!/^[a-z][a-z0-9_-]{0,47}$/i.test(id) || /^t3-code(?:-|$)/i.test(id)) {
    return "Unsafe MCP server ID";
  }
  if (!server.name.trim()) return "MCP server name is required";
  // Sign-in is defined for HTTP endpoints only; any other transport or unknown kind is refused
  // rather than ignored, so a stored credential can never be skipped by accident.
  if (server.auth !== undefined) {
    if (server.transport !== "http") return "MCP sign-in is only supported for HTTP servers";
    if (server.auth.kind !== "upstream-oauth") return "Unsupported MCP sign-in method";
  }
  if (server.transport === "stdio") {
    if (
      !server.command.trim() ||
      /[\r\n\x00]/.test(server.command) ||
      /[\r\n\x00]/.test(server.cwd) ||
      server.args.some((arg) => /[\r\n\x00]/.test(arg))
    ) {
      return "Unsafe stdio executable, directory or argument";
    }
    // Until a host-owned secret store exists, command arguments must never
    // carry authentication material or headers that can contain credentials.
    // Inspect both option names and values: `--header Authorization: Bearer …`
    // otherwise bypasses a flag-only check.
    if (
      server.args.some(
        (arg) =>
          /(?:^|[^a-z0-9])(?:bearer|authorization|password|passwd|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|credential)(?:$|[^a-z0-9])/i.test(
            arg,
          ) ||
          /^--(?:header|headers|http-header|env-file)(?:=|$)/i.test(arg) ||
          /^-H(?:=|$)/.test(arg),
      )
    ) {
      return "Do not put access tokens, credential environment variables or headers in MCP command arguments";
    }
    return null;
  }
  if (server.transport !== "http") return "Unsupported MCP transport";
  try {
    const url = new URL(server.url);
    if (
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      )
    ) {
      return "Remote MCP endpoints must use HTTPS";
    }
    if (url.username || url.password || url.hash) {
      return "MCP URL cannot contain credentials or fragments";
    }
    for (const key of url.searchParams.keys()) {
      if (/(?:token|password|secret|credential|authorization|api.?key|bearer)/i.test(key)) {
        return "MCP URL contains a credential-like query parameter";
      }
    }
    return null;
  } catch {
    return "Invalid MCP HTTP URL";
  }
}

/**
 * Servers this agent may reach through T3. The gateway enforces `allowedTools`
 * itself and re-checks the calling agent before every upstream call, so an
 * allowlisted server stays usable by any selected provider.
 */
export function selectHarnessMcpServers(
  registry: HarnessMcpSelection,
  provider: ProviderInstanceId,
  project: ProjectId,
): Readonly<Record<string, HarnessMcpServerConfig>> {
  return Object.fromEntries(
    Object.entries(registry).filter(([id, server]) => {
      if (validateHarnessMcpServer(id, server) !== null) return false;
      if (!server.enabled || !server.providerInstanceIds.includes(provider)) return false;
      // An empty list means every tool the server advertises.
      if (server.projectIds.length > 0 && !server.projectIds.includes(project)) return false;
      return true;
    }),
  );
}

/** Exact and case-sensitive: an allowlist never grants by prefix or pattern. */
export function harnessMcpToolAllowed(
  server: Pick<HarnessMcpServerConfig, "allowedTools">,
  toolName: string,
): boolean {
  return server.allowedTools.length === 0 || server.allowedTools.includes(toolName);
}
