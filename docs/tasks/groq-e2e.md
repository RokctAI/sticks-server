# Real Groq end-to-end tests (Ray, 2026-12-01): what is missing

Ray wants tests that talk to a real Stick through Groq and check outcomes across steps (say something, later ask it to
forget, check it forgot). Today `overlay/apps/sticks-engine/src/e2e-steps.test.ts` does the multi-step part with the
scripted model. A Groq version needs these first:

1. **A Groq route in the gateway.** Engine tests use `agentRuntime: "scripted"` (no model call), no other runtime value is
   defined here, and the engine refuses to start with any `*_API_KEY` in its env (`engine.ts:73-77`, `gateway.ts:14`).
   Provider keys live in the gateway; the tenant only holds `gateway_key` (patch 0005). `gateway.ts:7-10` knows only
   anthropic and openai headers.
2. **One CI secret name.** `live-tool-use.yml:24` reads `secrets.GROQ_API` into `GROQ_API_KEY`, while
   `docs/reports/2026-11-15-3.md:148` says `gh secret set GROQ_API_KEY`. Settle one. Also decide the trigger: today
   the live workflow is manual dispatch only; `ci.yml` never passes the key.
3. **Remember and forget tools.** This repo has no such tool and no way to read memory back. Memory is Engram
   (`/engram/remember`, `end-of-day-adapters.ts:71`); the summariser is not wired at Pulsar v0.11.0
   (`docs/pulsar-engine-interface.md:138-140`). The tools live in Pulsar or upstream.
4. **Run hooks (v0.13.0 repin).** Credits renewal cannot wake a stopped Stick (`engine.ts:228-229`) and a refusal is
   not recorded from a text-chat run (`docs/tasks/credits-state.md:14-20`), so `out` and `back` cannot be reached
   end to end yet; `e2e-steps.test.ts` covers `ok`, the ack no-op and the renewal auth.
5. **Reading a reply.** `threads/messages` has no payload or response shape in this repo (upstream `rpc.ts` is not on
   disk), so the test reads `message` rows (`role`, `blocks`) through Prisma.

Once 1 to 4 land, add a Groq case beside the scripted one: send a fact, ask to forget it, then ask for it and
check the answer and the memory store agree.

## Patch by patch (Ray, 2026-12-01: cover every patch where we can)

Driven end to end now (`e2e-steps.test.ts`, `engine.test.ts`): 0002 second organization/space refused and 0004
messaging off (`engine.test.ts:115-158`); 0008 turn time on every reply (steps block with `durationMs` on each Stick
reply); 0006 run-finished hooks only indirectly (a run completes). Not testable end to end yet, and why:

- **0001 pool idle timeout:** only a pool option (`pool.test.ts:6-23` checks the object); nothing observable over HTTP.
- **0003 cut app-level modules:** removed mounts are not driveable without upstream route paths (the patch removes
  `marketingEmailRoutes`, account export/import, inbound email, plugin submissions, `patches/0003:93-125`); only the
  source-text check `cut.test.ts:24-32` exists. Needs the upstream router paths to assert a runtime 404.
- **0005 catalogue through gateway:** needs a stub gateway and a run that uses the pi catalogue, i.e. a non-scripted
  runtime (the Groq route item above). `gateway-catalog.ts` is a twin that the engine does not import.
- **0006 routine gates:** needs a scheduled wake (run hooks).
- **0007, 0016 built-in skill text:** text only, no route.
- **0009 browse freely, 0010 prompt-injection guards, 0014 no tool servers, 0015 ask before installs:** each acts on a
  tool call (web_fetch, mail or page content, add_mcp_server, shell). The scripted runtime's tool-call support is
  unverified, so these wait for a model that calls tools (Groq) and the run hooks; their pure parts have in-patch tests
  (`0009:49-61`, `0010:201-274`, `0015:25-38`).
- **0012 content-length, 0013 zip end record:** upstream routes that call them are not in this repo; in-patch tests only
  (`0012:22-43`, `0013:44-52`).
- Stale notes found: `patches/README.md:3-4` says the series is empty; the series has no 0011;
  `engine.test.ts:53` reads `../../../sticks-contracts/used-procedures.txt` while this repo has `contracts/`.
