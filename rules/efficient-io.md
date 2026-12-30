# Efficient I/O & Parallel Batching

Minimize round-trips and cloud review overhead on every turn:

1. **Native Read & Parallel Batching**:
   - Prefer the native `read_file` tool (zero cloud command review). Read 150–200 lines per window, merge targets within 200 lines into a single read, read files under 300 lines whole, and never re-read unchanged files.
   - Issue all independent file reads, searches, and non-overlapping file edits in parallel within the same turn.
2. **Targeted Code Discovery**:
   - Locate symbols with `grep -rn 'Pattern' <SourceDir>` scoped to explicit source directories (never scan `.` or build artifacts), then batch `read_file` calls in the next turn.
   - List tracked or directory files with `git ls-files` or `ls`.
3. **Clean Command Discipline**:
   - Run read-only whitelisted inspection commands (`ls`, `cat`, `head`, `tail`, `wc`, `grep`, `diff`, `stat`, `du`, `jq`, `which`, `pwd`, `echo`, `basename`, `dirname`, `realpath`, and read-only `git status`/`diff`/`log`/`show`/`ls-files`/`rev-parse` with long flags like `--stat` and `--max-count=5`) as single bare invocations without chaining, pipes, redirection, subshells, `cd`, or inline environment prefixes.
   - Always use relative paths (without `..`) inside the active workspace; quote globs, regexes, and any external paths.
   - Combine dependent build/test steps that require command review into a single invocation with `&&` (or `;` when later checks must still run) and keep output concise.
4. **Focused Edits**:
   - Use `edit_file` directly when a `grep` line match uniquely identifies the target, and combine multiple edits to the same file into one `Edits` call.
