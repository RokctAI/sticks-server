# Changes we make to Rakazo

Rakazo is Apache-2.0. Every file a patch below touches is a modified file; this list is our
change notice for them (with each patch's own Subject line). Add a line here in the same PR
as a new patch; the house-rules check rejects a new patch that is missing from this list.

Re-fitted on 2026-12-17 onto the newest upstream release. 0012 and 0063 were copies of upstream PRs
that upstream has since merged, so they are gone. 0008 no longer touches the web app, which our
engine never builds.

| Patch | What it changes |
|---|---|
| 0001 | Pool idle timeout option |
| 0002 | Refuse second organization and space |
| 0003 | Cut app level modules |
| 0004 | Cut messaging |
| 0005 | Catalogue through gateway |
| 0006 | Run finished hooks and routine gates |
| 0007 | Remove building a plugin docs entry |
| 0008 | Stamp turn time on every reply |
| 0009 | Browse freely per bot |
| 0010 | Prompt injection guards |
| 0014 | Refuse add_mcp_server unless an operator allows Stick installs |
| 0015 | Ask the person before a Stick's shell installs software or runs a download |
| 0016 | Sticks platform skill |
| 0017 | Expose memory providers |
| 0018 | Sticks call observers |
| 0019 | Strip swear words from Stick-to-Stick handoffs and group posts |
| 0020 | Built-in skill Check tenders: the ask names missing compliance documents |
| 0021 | Stick react tool |
| 0022 | Claim only what tools did |
| 0023 | Flag soft tool failures |
| 0024 | Small screen picture |
| 0025 | built-in onboarding tools for onboarding Sticks only, answered by the engine with the Stick's own session token |
| 0026 | lesson_script_so_far for live lesson hosts only; the engine works out the taught part from the run's clock |
| 0027 | the engine's built-in plugins as built-in tools, answered by the engine with the run's own Stick and chat |
| 0028 | a picture the person sent goes to the model on its own turn only; later turns get its id and what the Stick said, and view_image fetches it again |
| 0029 | a reaction quotes a 200-character snippet of the message, not up to 20,000 characters; read_history fetches the whole message by id |
| 0030 | summaries never point to photos or files, only say what they showed |
| 0031 | Auto model chooser |
| 0032 | GitHub tools through the Sticks GitHub App, answered by the engine with the company's installation token |
| 0033 | a Stick attaches the GitHub repos it needs |
| 0034 | tender Submit card and tenders_submitted tool |
| 0035 | name the mailbox (Gmail or Email) on email send asks |
| 0036 | Hide secret pages and last click |
| 0037 | name the ERP document on a pulsar_submit ask (print template, Ray 2026-12-08) |
| 0038 | Gateway key is deployment model |
| 0039 | Sticks call themselves a Stick, never a Rakazo bot |
| 0040 | tools from the plugins repo as Sticks tools |
| 0041 | plugin tool lists (generated from RokctAI/plugins, do not edit) |
| 0042 | Gateway models are hosted |
| 0043 | defer heavy built-in tools behind find_tool |
| 0044 | Mark the owner's PA's messages to another Stick as from a shareholder |
| 0045 | Hold routine wakeups while the engine drains for an update (Hermes-style idle-wait) |
| 0046 | Deployment backup models from STICKS_BACKUP_MODELS, hosted by the gateway |
| 0047 | Skill use hooks for the skill curator |
| 0048 | Friendly message for an assigned Stick's credit limit |
| 0049 | Limit a space member to the Sticks assigned to them |
| 0050 | Teach upstream test stand-in databases the assigned-Sticks check |
| 0052 | coding-job GitHub tools (get_branch, create_branch, list_files, get_checks) |
| 0053 | answer hooks for cards posted without a model turn |
| 0054 | tender finds are code, not a Stick routine |
| 0055 | offer a run only the apps its person has connected |
| 0056 | correct_last_reply: a Stick fixes a mistake in its own newest reply |
| 0057 | the owner's phone number on the account (saved unverified; no SMS yet) |
| 0058 | name Sticks, not the engine, in prompts new in v0.26 |
| 0059 | routine watches can check plugin tools (watchToolProviders) |
| 0060 | tender find asks carry a `tender` object so the owner sees what it is before Accept (Ray 2026-12-12) |
| 0061 | tender find asks say whether they are a tender, grant or equity, so the ask carries a label (Ray 2026-12-12) |
| 0062 | list_files makes a missing folder (a new Stick's own) and lists it empty instead of failing the turn with ENOENT (Ray 2026-12-13) |
| 0064 | a Stick missing a tool or connection (GitHub not connected) or hit by a failed call says so and points to Plugins, never makes up output or errors (Ray 2026-12-14) |
| 0065 | correct_last_reply works on the Stick's newest reply when the person has written once since (the message pointing out the mistake); before, a turn's own trigger message always locked it (Ray 2026-12-14) |
| 0066 | tender find cards and the daily "more matches" line are shown to the owner only, never sent to the Stick's model (displayOnly; Ray 2026-12-15) |
| 0067 | a turn's time leaves out the time it sat paused waiting for the person (Ask user, takeover); before, a turn answered hours later showed 225m (Ray 2026-12-15) |
| 0068 | Auto and other models can be saved as the default when the member has a team connection: models/setDefault saves on it, as a deployment key (the app shows it as connected; before, every save returned "No model credential is connected"; Ray 2026-12-15) |
| 0069 | correct_last_reply stops creating its audit table at runtime: the app role cannot create tables in schema public, so every correction failed with 42501 even when the table existed; the engine creates the table at boot (Ray 2026-12-15) |
| 0070 | a gateway model (the one the hub pays for, shown as connected) can be saved for a Stick and as the account default: bots/update treated it as unconnected because the engine's billing is off ("Connect that model provider first"), and models/setDefault found no key row of the member's own ("No model credential is connected"). Fixed by Claude Duet (Ray 2026-12-17) |
| 0071 | the engine can put a note in front of a run's next model call after its tools (sticksTurnSteers), so near the credit limit a Stick is asked to finish its step, leave a note of where it got to and stop, instead of running on credit (credits-wrap-up.ts). Built by Claude Duet (Ray 2026-12-17) |
| 0072 | the calendar and reminder tools are offered only when the run can reach a calendar (a device that shares its calendars, or a calendar connection); the Sticks app shares none and Sticks keep calendars in their Google Calendar and Microsoft 365 plugins, so every call said "unavailable in this run". A Stick with no calendar tool names the plugin to connect, once. Fixed by Claude Duet (Ray 2026-12-15, queue item 77) |
| 0073 | web search tries again when the free search service (DuckDuckGo) is busy, rate limited, slow or unreachable, and the last error says why it is down and how many tries were made; before, one busy answer ended the search with "unavailable, try again later" (queue item 74, Ray 2026-12-15). Fixed by Claude Duet |
| 0074 | the engine can raise the thinking level of a run's next model call after a hard step (sticksThinkingBoosts): a risky step the second look held, or a write Pulsar refused or saved differently, gets more thinking instead of a bigger model (second-look.ts, queue item 60). Built by Claude Duet |
| 0075 | the engine can add its own notes to the end of a run's instructions before the model is called (sticksRunNotes); Sticks uses it to show a Stick up to two of the same person's earlier requests of the same kind that went well, with the steps that worked (run-examples.ts, queue item 58). Built by Claude Duet |
| 0076 | an ask card can carry a `stuck` part (what the Stick tried, where it stopped, what it needs, and up to three values to pick), so when a Stick runs out of fix-it tries on a step the engine posts an "I'm stuck" card instead of the Stick giving up in plain text (stuck-cards.ts, queue item 62). Built by Claude Duet |
| 0077 | show_steps: a Stick shows the steps of the work under way (done, doing, to do) live at the bottom of the person's chat while it works, as a thread.meta event { sticksSteps } the Sticks app reads; the list goes when the run ends, and it is never a step of the reply (Ray 2026-12-18: "Can sticks get this? Steps at the bottom as it works"). Built by Claude Duet |
| 0078 | models/credentials lists the team connection (the organization's) that runs the member's main model, as its own entry offering only that model, so the Sticks app's Models screen and pickers show it; before, a member with no key row of their own saw nothing for it (queue, was sticks-server #340). Fixed by Claude Duet |
| 0079 | the engine can set a run's step size (tool calls before it is told to finish with what it has) and prompt length (input tokens each model call stays under) before its turn (sticksRunLimits), from the per-model profile of the model the run is on (model-profile.ts, `STICKS_MODEL_PROFILE_LIMITS`); unset by default, and a limit only ever tightens a run (queue item 61). Built by Claude Duet |
| 0080 | the in-memory job queue tries a failed job again, like upstream's Postgres queue (Graphile): after e^tries seconds, up to the job's own limit (25 by default), telling the handler which try it is on; before, a job that threw once was dropped, and every handler was told it was on its last try. Not retried: a job cancelled or replaced while it ran. Fixed by Claude Duet (Ray 2026-12-19: "make sticks stable than" upstream) |
| 0081 | the in-memory job queue tells a journal (jobJournals) of each job as it is queued, ends and gives up, and restore() puts back what a journal kept; the engine keeps it in sticks_jobs (durable-jobs.ts), so a restart or deploy no longer drops queued and delayed jobs (a failed brief's second try, wait expiries, a computer's sleep), and a job that gave up is kept a week for replay. Built by Claude Duet (Ray 2026-12-19) |
| 0082 | the engine's notes after a batch of tool calls (sticksTurnSteers, patch 0071) are told which tools the batch ran and which failed; every hook sees every batch and two notes go together, so a note given once is never lost. Sticks uses it so a Stick checks its result before it says a job is done: a run that made or changed something and has not looked at it since is told once to check it or say what is unchecked, and a run that ends that way is written as unchecked_end (checked-before-done.ts, queue item 88, an idea from mercury-agent). Built by Claude Duet |
| 0083 | find_tool keeps a result whole when every hit is a built-in tool, so a deferred definition longer than the 12,000-character result limit (schedule_create, about 16k since patch 0043) reaches the Stick whole; before, the Stick got cut-off JSON without the later scheduling options (watches, cron, repeats). Connector, catalog and paid-service hits keep the limit, since their text comes from outside, even one that borrows a built-in name. Found by Rakazo's review of our upstream PR (Rakazo #9513). Fixed by Claude Duet |
| 0084 | set_duty takes `company_hours` (the chief of staff sets the business's working hours, which every Stick without hours of its own follows) and `always_on` (a Stick stays on duty around the clock whatever the company's hours); `hours:null` now means follow the company's hours, and the tool tells the Stick that work a person gives after hours is approved overtime (duty.ts "Company hours", overtime.ts, Ray 2026-12-20: "Other sticks have to get working hours from company working hours"). Built by Claude Duet |
| 0085 | a backup model behind the model gateway (STICKS_BACKUP_MODELS, patch 0046) starts on the gateway key like the main model; before, its key was looked up through the member's own connections and, with the engine's billing off (the hub's wallet pays), refused ("Connect that model provider first"), so every backup in every failed run was skipped as "could not be prepared". When the main model failed because its account is out of credit, a backup on that same account (same provider, connection and key) is skipped as "Same account as the main model, which is out of credit", and the fixed refusals that quote no key are named instead of the general reason. Found by queue item 85's live read of the 17 to 18 Dec failures; fixed by Claude Duet (queue item 94) |
| 0086 | a new Sticks built-in tool, `set_vat_number`: the chief of staff sets the business's VAT number when the owner gives it after onboarding, or clears it when the owner says the business is not registered for VAT; a valid number unlocks VAT, none locks it (pay vat_registration). It always asks the owner before it runs. The Sticks engine lets only the chief of staff call it (company-vat.ts), and the business's site accepts it only on the owner's own word (agent api.sticks.set_vat_number, queue item 248, Ray 2026-12-20: "Vat we need vat number"). Built by Claude Duet |
| 0087 | a run sends the Sticks engine its own id, and whether it answers someone else than its own person in a shared chat app, instead of the person's engine email (patches 0027 and 0055); the engine finds who asked from the run and names them as Pulsar knows them (asker.ts). Before, everyone but the platform's owner went to Pulsar under a made-up address, so a business's Sticks found none of the apps its people connected (agent queue item 393). Built by Claude Duet |
| 0088 | four new Sticks built-in tools, `list_automations`, `switch_on_automation`, `switch_off_automation` and `leave_out_of_automations`: the chief of staff shows the owner the ready-made messages a business can send its customers by itself, switches one on or off when the owner asks, and leaves one invoice or booking out, such as a disputed invoice. Switching one on asks the owner in every approval mode, on a card with the whole subject and message, and never offers "Always allow". The Sticks engine lets only the chief of staff call them (automations.ts), and the business's site takes a yes only from its owner (core api.automations, agent queue item 468, Ray 2026-12-22: "Build"). Built by Claude Duet |
| 0091 | a message for a business whose plan is stopped, because it was not paid or has ended: Pulsar refuses a new run with `plan_stopped`, and the person reads why, not that they are out of credits (agent queue item 496). Built by Claude Duet |
| 0095 | a Stick's list of choices (`ask_user`) takes a short reason per option (`reasons`), which goes out as "option: reason": the Sticks app draws it in small grey words under the option, and the Stick gets its own option back without it. A colon or a dash inside an option or a reason never splits it. An explanation that belongs to no single option (`detail`) stands in the question itself; before, both stood in lines the Sticks app doesn't draw, so a person picked without reading what the choices were about (agent queue item 749). Built by Claude Duet |
| 0096 | a run takes `schedule_create` and `schedule_update` too from the Sticks engine's list of tools it must not offer (patch 0027 took Sticks tools only). A chief of staff's check of an owner's mailbox gets neither, so nothing it could set up or rewrite goes on after the owner switches the check off (mailbox-check.ts, agent queue item 402). Built by Claude Duet |
| 0097 | a tender or grant find (patch 0060) names the business it fits, so that the Sticks app and Launcher can say whose it is to an owner with several businesses (agent queue item 823). Built by Claude Duet |
| 0100 | a ticket on the team board that wakes a Stick says which run wrote it (`ticketWakeHooks`), or that a person did. The Sticks engine keeps that (run-from.ts), so a ticket a chief of staff writes during its own brief does not count as its person asking and opens no mail (agent queue item 862). Built by Claude Duet |
| 0101 | the team list's line for a Stick with several open tenders or grants says how many there are ("3 opportunities for you") and no kind; with one left it is that one's own words, also when a newer card is answered already. The Sticks app shows that line on the home, on the Stick's page, in the list of chats and in a notification; before, it was the newest card's words, so a person read "grant" and opened a tender (Ray 2026-12-24). Built by Claude Duet |
| 0102 | the team board says when a ticket moves from one status to another (`ticketMovedHooks`), with the Stick it was assigned to. The ticket itself keeps only its present status, so nobody could tell that a finished job was sent back; the Sticks engine keeps that, and such a job does not count for a Stick's v2 look (stick-v2.ts, Ray 2026-12-25). Built by Claude Duet |
| 0103 | a Stick that another Stick makes gets a name of its own (`newBotHooks`): the Sticks engine keeps a name that no Stick on the platform has and gives another in place of a taken one, and writes down one gender, never both (hire-names.ts). The new one's texts call it by that name, the answer tells the Stick that hired it, and `name_is_owners` keeps a name the owner chose (Ray 2026-12-24). Built by Claude Duet |
| 0104 | an email a Stick opened and does not need leaves the transcript: the mail tools take the ids of such emails (`not_needed`), and one line stays in the place of each, with its sender, subject and date; before, its whole text was sent along again with every later model call (Ray 2026-12-24: "if the email is not what it wants it can forget it?"). Built by Claude Duet |
| 0105 | connect_app shows the Sticks engine's own card with a Connect button in the Stick's chat, for the apps the Sticks app can sign in to (Gmail, Microsoft 365, any other mailbox, Google Calendar and Drive, QuickBooks, Xero, Sage, GitHub), and the Stick carries on once it is connected. Upstream's card is for its own catalogue, which this server does not have, and the Sticks app never drew it (Ray 2026-12-24). Built by Claude Duet |
| 0106 | a new Sticks built-in tool, `check_credits`: a Stick looks up the credits its business has left, when they renew and its own limit for a day, and with `steps` whether that much work fits before it would have to wrap up. Always listed, reads only, no approval. The Sticks engine answers it (credits-look.ts), and puts the same figures in front of a Stick at the start of a turn that needs them, so an answer about credits costs no extra model turn. Before, a Stick only got a note near the end (Ray 2026-12-24: "Sticks should be able to check it currently get nudged I think"). Built by Claude Duet |
| 0112 | a new Sticks built-in tool, `tenders_equity`: a Stick asks whether an investor may be suggested to the owner for one need. The Sticks engine answers it (equity-asks.ts): Pulsar checks the owner's own switch (off until they turn it on), that tenders, grants and a loan can't bring it, and that the business has real sales and books; at most once in half a year the owner gets one card. And a message about investing, or to a funder, asks a person in every approval mode, on a card without "Always allow", whatever rule or reviewer there is, so that nothing goes to an investor without the owner's yes (Ray 2026-12-24: "Yes, build equity"). Built by Claude Duet |
| 0115 | a question may carry `recommend: false`, for a question of fact or one that deletes: the Sticks app then marks no answer as the recommended one (the offers to clear an old project, `project-offers.ts`). `tenders_submitted` takes `how: email` without a reference, so a bid sent from the owner's own mailbox leaves a record too; before, only a portal's did (agent queue item 822). Built by Claude Duet |
| 0108 | a run that reads one of the platform's own skills, by `skill_read` or because a person or a routine named it, tells the Sticks engine (`platformSkillHooks`), which notes the version of the skill beside the run (platform-skills.ts, Ray 2026-12-25: "Should skills be versioned?"). So work done with a rule that turns out wrong can be found again. Owners never see versions. Built by Claude Duet |
| 0109 | a new Sticks built-in tool, `bbbee_affidavit`: works out the likely B-BBEE level of a South African business and fills in its affidavit, never signed (bbbee.ts, skill skills/bbbee, Ray 2026-12-25: "Yes, add it"). It refuses ownership or turnover that the papers don't bear out, and fronting. It changes nothing outside the Stick's own computer, so it asks no approval. Built by Claude Duet |
| 0113 | a new Sticks built-in tool, `track_email`: a Stick waits for an email from somebody it did not write to, goes on waiting in a conversation, lists what it waits for in the chat, or stops. The Sticks engine keeps the list, looks in the mailbox without a model turn and wakes the Stick in the same chat when the email is there (mail-tracking.ts); answers to emails that Sticks send are waited for by themselves. `email_search` and `email_read` take the uids of emails that are not needed any more, and `email_read` gives the quoted part or the rest of a long email when asked (Ray 2026-12-24: "Yes, build tracking"). Built by Claude Duet |
| 0114 | a new Sticks built-in tool, `email_open_file`, beside the Gmail one from the plugins repo (`gmail_open_file`, patch 0041): a Stick opens a file attached to an email, such as a supplier's PDF quote. The Sticks engine reads it in its sandbox (open-file.ts); a picture, or the pages of a scan, reaches the model as pictures, is not kept with the reply as a screenshot, and leaves the transcript with an email that is not needed (patch 0104) (Ray 2026-12-24: "Yes, add attachments"). Built by Claude Duet |
| 0117 | the Pulsar tools of a Stick take two more areas, `lms` (a school's courses, lessons and announcements) and `lending` (loans, payouts and repayments). The Sticks engine only reads them, and only for a Stick whose owner said yes (record-access.ts). Built by Claude Duet |
| 0098 | two new Sticks built-in tools. `hand_in_answer`: the Stick an owner picked for a room with another business hands in the answer that business asked for (rooms.ts, agent queue item 299). `business_job`: a chief of staff writes a brief for another business of the same owner, hands the work back, or reads what came back (room-jobs.ts, agent queue item 1004). Both stay with the business until the owner reads and sends them in the app, so neither sends anything itself. Built by Claude Duet |
| 0118 | a new Sticks built-in tool, `weekly_brief`: once a week the chief of staff of each business a platform owner runs hands three short lists (on track, needs attention, needs the owner) to the hub's senior chief of staff, who makes one read of them (weekly-briefing.ts, Ray 2026-12-26: "Yes, weekly"). The senior chief leaves a business out, or takes it in again, on the owner's word. Sends nothing out and changes no record of a business. Built by Claude Duet |
