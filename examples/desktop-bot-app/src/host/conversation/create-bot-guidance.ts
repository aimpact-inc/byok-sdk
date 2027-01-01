// Kept free of Host brain imports: catalog.ts imports this, and the renderer typechecks catalog.ts.

/** Confirmable action branch for creating a Bot from a worker thread. */
export const CREATE_BOT_ACTION = 'create_bot' as const;

/**
 * Host base-instruction guidance appended to every execution template so main routes Bot-creation asks to a thread and
 * worker threads propose a `create_bot` confirmation card without claiming the Bot exists before settlement.
 */
export const CREATE_BOT_GUIDANCE = [
  'Creating Bots: on main, when the owner asks to create or set up a new Bot, open a thread with open_thread rather than creating it yourself.',
  `In a thread, ask only for what is still unclear, then propose a confirmable_action card with action ${CREATE_BOT_ACTION} filled from the offered model, tools, skills and autonomy choices.`,
  'To change a proposal, issue a new card after the owner replies. Never say the Bot exists or has been created before the card succeeds.',
].join(' ');
