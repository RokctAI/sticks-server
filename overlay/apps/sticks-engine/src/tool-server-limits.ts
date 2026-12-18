// Limits for a Stick's tool servers (queue item 84; rest of item 66). A Stick's computer jobs are held to its allowed
// websites (job-sites.ts, sandbox/job-wall.ts), but its tool servers do not run as jobs, so that wall does not cover
// them. Each kind gets a limit of its own:
//
// - A remote tool server (streamable HTTP or SSE) is reached by the engine at the one address it was added with, and
//   upstream follows a redirect only to that same host (packages/adapters/src/mcp/mcp-redirects.ts). Private addresses
//   are refused unless the operator sets MCP_ALLOW_PRIVATE_ENDPOINT. A Stick cannot add one itself (patch 0014): a
//   person asks for it with Request an app. So a remote server reaches its own host and nothing else.
// - A local tool server (stdio) is a program that would run inside the engine, next to its database login and keys,
//   with the engine's whole network and no site list at all. While the site lists are on, Sticks never starts one:
//   MCP_STDIO_ENABLED is switched off before upstream reads it. STICKS_JOB_SITES=any (the switch that turns the lists
//   off) is the only way to let an operator's MCP_STDIO_ENABLED=true through.

/** True when the site lists are on: STICKS_JOB_SITES is anything but "any". */
export function siteListsOn(env: NodeJS.ProcessEnv): boolean {
  return (env.STICKS_JOB_SITES ?? "").trim().toLowerCase() !== "any";
}

/**
 * Applies the limits before the engine starts upstream. `env` is where the engine reads its settings; `target` is the
 * environment upstream reads MCP_STDIO_ENABLED from (process.env). Returns the line it logged, if it switched local
 * tool servers off.
 */
export function limitToolServers(env: NodeJS.ProcessEnv, target: NodeJS.ProcessEnv = process.env): string | undefined {
  if ((target.MCP_STDIO_ENABLED ?? "").trim() !== "true" || !siteListsOn(env)) return undefined;
  target.MCP_STDIO_ENABLED = "false";
  const line =
    "Local tool servers stay off: they would run outside every Stick's allowed websites. STICKS_JOB_SITES=any turns the site lists off and lets them run.";
  console.warn(JSON.stringify({ msg: line }));
  return line;
}
