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
