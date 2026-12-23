Manage active goal-mode objective.

Single `op` field:
- `create`: starts goal; enables goal mode. Requires `objective`; optional positive `token_budget`. Only when no goal exists and none is paused.
- `get`: returns current active/paused goal and remaining token budget.
- `resume`: re-activates paused goal for continued work.
- `complete`: submit only after every required deliverable is verified against current evidence. NEVER because budget is low or a turn is ending. For independent review, include `evidence` mapping each requirement to concrete outcomes, relevant artifacts and actual check results. Submit directly as the only tool call. A rejection means the goal is not complete.
- `drop`: discards current goal without completing it and ends goal mode; `goal` tool leaves your tool set immediately, so you cannot `create` a replacement (not even later in the same turn or eval cell). To change the objective, NEVER drop; ask the user to set the new goal.

Managed goal: only `get` and `complete` are available to you; only the user can change, resume, or discard it. If paused, stop. For an unmanaged paused goal, `resume` before continuing.

If an acceptance command is set, finish all other tools and background work first. Subject to normal permissions, run that exact command with `bash` as a single foreground call (default working directory, no `pty`, service or async). It must exit 0; any later work requires another check. Never substitute a reported or simulated result.
