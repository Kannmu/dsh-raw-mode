# Raw Mode for DeepSeek Harness

Windows agent preset `raw-mode` (`dsh-raw-mode`). Designed for **DSH 0.2.2-rc.5 on Windows x64** with **PowerShell 7** (`pwsh` on `PATH`) and a normal DSH Desktop/Web composition.

## Install

In DSH, open **Settings → Plugins** and install the bundle by npm package name (`dsh-raw-mode`, using `https://registry.npmjs.org/`), or install the [v0.1.5 release archive](https://github.com/Kannmu/dsh-raw-mode/releases/download/v0.1.5/dsh-raw-mode-0.1.5.tgz). Select **Raw Mode** in a **new session** before sending the first message. If the plugin manager reports that activation requires a reload, restart DSH first. `read_image` is available for models that declare image input support.

**Upgrading from v0.1.0:** Disable the old `@local/dsh-raw-mode` bundle before enabling `dsh-raw-mode`; both declare the same preset ID. Do not remove its package while an old Raw Mode session is open.

For Git installs, copy the full commit SHA for `v0.1.5` from the [release](https://github.com/Kannmu/dsh-raw-mode/releases/tag/v0.1.5) and use `git+https://github.com/Kannmu/dsh-raw-mode.git#<commit>` as the install source.

## Behavior

- The preset presents `pwsh` and `read_image` to the model. `pwsh` accepts `description` and `command`, with optional `timeoutMs` and `workdir`. It uses the session's standing sandbox policy and ignores obsolete escalation arguments. Each command runs in the foreground with a 120-second default deadline and a 4-hour cap for explicit `timeoutMs`. DSH manages the working directory and subprocess tree, and hides the tool console. `Start-Process` reuses the shell console by default. Explicit window styles and shell verbs keep their native behavior. Use `ProcessStartInfo` with `UseShellExecute = $false` and `CreateNoWindow = $true` when a child needs to run without a console.
- The first model request includes workspace instructions (such as `AGENTS.md`) and a runtime-context snapshot from DSH's native loaders. Raw Mode retains these messages when folding tool history.
- One model step can submit several tool calls. DSH's native scheduler defaults to a limit of 10 concurrently running calls for tools that opt in; native `pwsh` does not opt in, so a batch of PowerShell calls runs in order before the next model request.
- Each stream spills above 32 KiB. The model gets an ANSI-free UTF-8 head/tail preview and the native spill path; the spill file retains the original bytes and is subject to OS temporary-file cleanup.
- Within a turn, requests extend the previous history until the projected messages, tool schemas, and output reservation reach an estimated 75% of the context window. Raw Mode then folds older tool history while keeping up to two complete tool steps. Each new human message (including after Stop) also folds earlier tool history. Previous human and assistant text stays verbatim in the session, and the original DSH journal remains intact.
- Folded calls, results, and image references go to a UTF-8 `.log` file per session in `.archived_context` at the root of the session's current working directory. Records start with `<<<SEQ:12 tool/result>>>` and end with `<<<END:12>>>`. Output keeps its line breaks, so `rg -n -C 5 -- 'search text' <log-path>` shows just the nearby lines.
- After upgrading or changing the session working directory, the next human message rebuilds the archive in the current workspace from the DSH journal and updates the path in model context. Existing archive files remain in their original locations.
- Archives can contain sensitive output. Images are archived by reference and stay in the DSH attachment store. Keep the bundle enabled when resuming a Raw Mode session. DSH 0.2.2-rc.5 does not support unloading a message projection while a live session is using it.

## Tests

With Node.js 24 and PowerShell 7 on Windows, run `npm ci --ignore-scripts` and `npm test`. The suite mounts the actual DSH agent loop and native tools. The wire-format test uses a local OpenAI-compatible fixture and does not require provider credentials.
