# Raw Mode for DeepSeek Harness

Agent preset `raw-mode` (`dsh-raw-mode`) for **DSH 0.2.2-rc.5 or later** with a normal DSH Desktop/Web composition. It exposes one native DSH shell, `read_image`, and `ask_user_question`. The system prompt and shell follow the **DSH host**, not the browser or the user's login shell.

| Host | Shell tool | Required on `PATH` |
| --- | --- | --- |
| Windows | `pwsh` | PowerShell 7 (`pwsh`) |
| macOS / Linux | `bash` | Bash (`bash`) |

## Install

In DSH, open **Settings → Plugins** and install the bundle by npm package name (`dsh-raw-mode`, using `https://registry.npmjs.org/`). Select **Raw Mode** in a **new session** before sending the first message. If the plugin manager reports that activation requires a reload, restart DSH first. `read_image` is available for models that declare image input support.

**Upgrading from v0.1.0:** Disable the old `@local/dsh-raw-mode` bundle before enabling `dsh-raw-mode`; both declare the same preset ID. Do not remove its package while an old Raw Mode session is open.

For Git installs, copy the full commit SHA for the desired version from the [tags](https://github.com/Kannmu/dsh-raw-mode/tags) and use `git+https://github.com/Kannmu/dsh-raw-mode.git#<commit>` as the install source.

## Behavior

- Windows `pwsh` takes `command` and optional `timeout_s` (integer seconds, 1–14400). It runs PowerShell 7 with `-NoProfile` in the session directory. For example: `{"command":"rg --files","timeout_s":30}`. If the running process cannot find `rg`, Raw Mode checks the persisted machine and user PATH, then DSH Desktop's bundled ripgrep. Only the child process PATH is extended.
- macOS and Linux `bash` accepts `description` and `command`, with optional `timeoutMs` and `workdir`. Both shells run in the foreground with a 120-second default deadline and a 4-hour cap. They use the standing DSH sandbox policy and ignore obsolete escalation arguments.
- `ask_user_question` uses the native DSH question UI for decisions or missing input. Each entry in `questions` needs a unique `id` and `question`. Choices (`options` with `label` only) and `multi_select` are optional. A skipped question is not consent.
- On Windows, DSH hides the tool console. `Start-Process` reuses the shell console by default. Explicit window styles and shell verbs keep their native behavior. Use `ProcessStartInfo` with `UseShellExecute = $false` and `CreateNoWindow = $true` when a child needs to run without a console.
- Every fold starts a new request series with DSH's system prompt and current tool definitions. Raw Mode reloads the local workspace baseline (including `AGENTS.md`) using DSH's instruction loader and keeps the latest runtime snapshot instead of accumulating obsolete versions. Remote workspaces use the host's native discovery. Replaying a saved fold uses the recorded snapshot, not today's files.
- One model step can submit several tool calls. DSH's native scheduler defaults to a limit of 10 concurrently running calls for tools that opt in; neither native shell opts in, so a batch of shell calls runs in order before the next model request.
- Each stream spills above 32 KiB. The model gets an ANSI-free UTF-8 head/tail preview and the native spill path; the spill file retains the original bytes and is subject to OS temporary-file cleanup.
- Within a turn, requests extend the previous history until provider-anchored usage (or the local estimate before the first response), tool schemas, and output reservation reach an estimated 75% of the context window. Raw Mode then folds older tool history while keeping up to two complete tool steps. If a provider still reports context overflow, Raw Mode folds and retries once before allowing the error to finish. Each new human message (including after Stop) also folds earlier tool history. Original user messages (including images and files), all assistant text and archive locations stay in context. Older tool traffic, reasoning and provider replay metadata are not replayed. The original DSH journal remains intact.
- Folded calls, results, and image references go to a UTF-8 `.log` file per session in a private subdirectory of the host's system temporary directory (`dsh-raw-mode-archives` on Windows, `dsh-raw-mode-archives-<uid>` on macOS and Linux). Changing workspaces does not move the log. Records start with `<<<SEQ:12 tool/result>>>` and end with `<<<END:12>>>`. Output keeps its line breaks, so `rg -n -C 5 -- 'search text' <log-path>` shows just the nearby lines.
- Archives can contain sensitive output, including answers to questions. Images are archived by reference and stay in the DSH attachment store. Keep the bundle enabled when resuming a Raw Mode session. DSH 0.2.2-rc.5 does not support unloading a message projection while a live session is using it.

## Tests

With Node.js 24, ripgrep (`rg`) and the native shell listed above, run `npm ci --ignore-scripts` and `npm test`. The suite mounts the actual DSH agent loop and native tools. The wire-format test uses a local OpenAI-compatible fixture and does not require provider credentials.
