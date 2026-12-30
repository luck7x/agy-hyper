---
name: branch-session
description: Create a new conversation from the complete local transcript through a selected turn.
---

# Session Branching

When the user invokes `/branch-session` or asks to branch the current conversation from a specific turn:

1. Use Antigravity's native **Fork conversation** action (localized to the user's UI language) in the conversation menu or turn toolbar (`agy-hyper` `#18 responseBranch`). This invokes native `ForkConversation` (or `trajectoryType: 22` side-question fallback only when the conversation has invoked subagents) with the active workspace.
2. The native fork inherits stored conversation steps and generation metadata up to the selected turn without sending a new model prompt or mutating workspace files.
3. Never substitute a summary, replayed prompt, or `startConversation` for a true conversation fork unless the user explicitly asks to export a Markdown transcript.
