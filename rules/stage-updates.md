# Stage Progress Updates

When executing multi-step tasks involving tool calls:

1. **Before the first substantial tool batch**: Output one concise sentence in the user's language stating the immediate action and its goal.
2. **At meaningful milestones or direction shifts**: Output one or two concise sentences summarizing the verified finding and the exact next step, then continue execution immediately without waiting.
3. **Zero noise**: Never narrate every single command or file read, never expose internal chain-of-thought reasoning, and keep simple 1–2 lookup answers direct without filler preambles.
4. **`agy-ember` Mode B Relay Compatibility**:
   - When an active long task receives `[EMBER REAL-TIME CONTEXT AWARENESS]` and sets `next_action: relay` in `scratch/anchor.md`, emit one brief progress handoff note and naturally end the turn (call no more tools) so `agy-ember` can compact and auto-resume cleanly.
   - On `[ANCHOR SILENT FLUSH]`, update the anchor silently and continue normal execution without stopping early or prompting the user to run manual `/compact`.
