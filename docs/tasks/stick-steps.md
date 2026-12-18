# A Stick's live steps in its chat

Ray, 2026-12-18: "Can sticks get this? Steps at the bottom as it works" (a task's steps showing at
the bottom of the chat while the work runs).

- Engine: patch 0077 adds the built-in `show_steps` tool. A Stick calls it with the whole list each
  time (`[{ text, state }]`, state `todo`, `doing` or `done`, at most one `doing`, up to 12 steps of
  up to 120 characters). The engine appends a `thread.meta` event `{ sticksSteps: [...] }` with the
  run's id; `threads/subscribe` sends it to the app like any other event. Nothing is saved for the
  model, and the call is never a step of the reply or of the live "Running a command" line.
- App: the chat reads the newest `sticksSteps` of the running run and shows them under the working
  line, above the chat box, while the Stick works. When the run ends (`run.completed`, `run.failed`,
  `run.cancelled`) the list goes; the reply's own steps stay as before.
- Limit: a chat opened in the middle of a run shows the steps from the Stick's next update on.
