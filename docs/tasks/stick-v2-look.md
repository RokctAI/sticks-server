# When a Stick is v2

Ray, 2026-12-25: v1 is every Stick's first look, v2 is "Earned for good", and "Chief of staff must always in the transformation". On how many jobs: "Decide". Code: `stick-v2.ts`.

- **How many:** 20 good jobs (`V2_JOBS`), about four weeks at one a working day. The first idea was 50, which would take ten weeks at that pace.
- **A good job:** a board job that is done, or that waited a week in For your review; something a person asked in a chat that was finished with real work and that no board job covers; timed work, once a day at most.
- **Not a good job:** a board job that was opened again after it was finished (`ticketMovedHooks`, patch 0102; whoever opens it, since a Stick does so itself when its owner says in a chat to do it over), and a reply with a thumbs-down or "That was wrong".
- **Past work:** counted at the first look. Nobody kept which board jobs were sent back before patch 0102, so those count.
- **Always v2:** a business's chief of staff and the hub's senior chief of staff. A "chief of staff" that another Stick made is an ordinary Stick, as in hiring.
- **In front of its owner:** "Transformation should always happen when user is there" (Ray, 2026-12-25). Twenty good jobs make a Stick ready (`at`); it is v2 once its owner has seen it change (`seen_at`). Until then it stays drawn as at job 19. A Stick that earned it from past work waits too. Ours: with more people in a business only an owner's app plays the change, the others see v2 afterwards; if the app closes halfway it plays again next time; two devices at once are harmless; a Stick made chief of staff while it waits is v2 at once.
- **For good:** a row in `sticks_v2_looks` is never taken away. `sticks_v2_jobs` holds ids and times only.
- **When:** every 15 minutes, with the other defaults.
- **The app:** `GET /internal/stick-looks` (signed-in person) answers `{needed, sticks: [{id, v2, jobs, ready, play}]}` for every Stick in the person's spaces, the first to be ready first. The app plays the change for each Stick with `play`, one after another, and after each calls `POST /internal/stick-looks/seen` with `{id}`. The app does not read it yet: the v2 drawings in the app wait for Ray's yes.
