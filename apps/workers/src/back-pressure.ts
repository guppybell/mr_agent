// Back-pressure for the inbox workers (plan 8.2 step 9): an account with more than 500 pending work rows,
// or whose oldest pending row has waited more than 10 s, is "catching up", so its drafts pause while
// messages are still stored and other side jobs still run. Thresholds are ours (r11).

/** Pending inbox_work rows of one account above which drafting pauses. */
export const BACKLOG_MAX_PENDING = 500;

/** Age of the oldest pending row above which drafting pauses. */
export const BACKLOG_MAX_AGE_MS = 10_000;
