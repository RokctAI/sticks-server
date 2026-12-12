// Stateless Sticks (Ray, 4 Dec): the Onboarding Stick and a lesson host keep nothing between messages. Each turn
// starts from what the message and its tools give it (the hub's onboarding state, the taught lesson script).
// Upstream lets a bot switch built-in tools off per bot (bots."disabledBuiltinTools"); a switched-off tool is
// never offered to the model (packages/adapters/src/runs/tools/run-tool-selection.ts). We switch off every tool
// that writes memory, notes, tasks or skills, or reads back earlier chats, so the Stick cannot keep state.
// Removing the Stick when its work ends (onboarding finish, lesson run end) is then only cleanup.

/** Built-in tools a stateless Stick never gets (names from upstream packages/contracts/src/bots/builtin-tools.ts). */
export const STATELESS_DISABLED_TOOLS: readonly string[] = [
  // memory
  "remember", "save_memory", "recall_memory", "forget_memory", "reflect_memory", "suggest_team_learning", "delete_shared_memory", "read_memory_archive",
  // notes and to-do lists
  "scratchpad_list", "scratchpad_add", "scratchpad_update", "scratchpad_complete", "scratchpad_remove",
  "board_tickets", "ticket_get", "ticket_create", "ticket_update", "ticket_comment",
  // reading back earlier chats
  "search_history", "read_history",
  // things that outlive the run
  "skill_create", "skill_update", "skill_delete", "schedule_create", "schedule_update", "create_reminder",
  "write_file", "save_page", "spawn_bot", "create_child_routine",
];
