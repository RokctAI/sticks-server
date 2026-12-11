// Memory notes that permanent Sticks and the boards share (boards.ts, market-watch.ts). Kept apart so neither module
// has to load the other first.

/** A permanent Stick's brief for its proxy: positions, findings, numbers, what it asks the boards for. */
export const BRIEF_FOR_BOARD_PATH = "brief-for-board.md";
/** Where its proxies' private reports land in a permanent Stick's memory (newest first, last 10 kept). */
export const BOARD_REPORTS_PATH = "board-reports.md";

export type Lead = { id: string; spaceId: string; userId: string };
