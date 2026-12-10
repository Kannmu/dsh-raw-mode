# Raw Mode for DeepSeek Harness

Windows agent preset `raw-mode` (`dsh-raw-mode`). Designed for **DSH 0.2.2-rc.5 on Windows x64** with **PowerShell 7** (`pwsh` on `PATH`) and a normal DSH Desktop/Web composition.

## Install

In DSH, open **Settings → Plugins** and install the bundle by npm package name (`dsh-raw-mode`, using `https://registry.npmjs.org/`) once it is available on that registry. The [v0.1.1 release archive](https://github.com/Kannmu/dsh-raw-mode/releases/download/v0.1.1/dsh-raw-mode-0.1.1.tgz) works without npm publication. Select **Raw Mode** in a **new session** before sending the first message. If the plugin manager reports that activation requires a reload, restart DSH first. `read_image` is available for models that declare image input support.

**Upgrading from v0.1.0:** Disable the old `@local/dsh-raw-mode` bundle before enabling `dsh-raw-mode`; both declare the same preset ID. Do not remove its package while an old Raw Mode session is open.

For Git installs, copy the full commit SHA for `v0.1.1` from the [release](https://github.com/Kannmu/dsh-raw-mode/releases/tag/v0.1.1) and use `git+https://github.com/Kannmu/dsh-raw-mode.git#<commit>` as the install source.

## Behavior

- Only native `pwsh` and `read_image` are presented to the model. PowerShell runs synchronously, with a 120-second default deadline and a 4-hour cap for explicit `timeoutMs`. It uses DSH's working directory, sandbox, and managed subprocess tree. The preset does not grant or approve escalation.
- The first model request includes workspace instructions (such as `AGENTS.md`) and a runtime-context snapshot from DSH's native loaders. Raw Mode retains these messages when folding tool history.
- One model step can submit several tool calls. DSH's native scheduler defaults to a limit of 10 concurrently running calls for tools that opt in; native `pwsh` does not opt in, so a batch of PowerShell calls runs in order before the next model request.
- Each stream spills above 32 KiB. The model gets an ANSI-free UTF-8 head/tail preview and the native spill path; the spill file retains the original bytes and is subject to OS temporary-file cleanup.
- Within a turn, requests extend the previous history without rewriting it. If estimated context reaches roughly 85%, Raw Mode deterministically folds older tool history while keeping up to two complete tool steps. On the next human message (including after Stop), earlier tool calls/results and removed image references go to one JSONL file per session under `$env:DSH_PROFILE_DIR\raw-mode\archive`. Previous human and assistant text is preserved verbatim. The original DSH session journal is not deleted or rewritten.
- Archives are local plaintext and can contain sensitive output. Images are archived by reference, not copied from the DSH attachment store. Keep the bundle enabled when resuming a Raw Mode session; DSH 0.2.2-rc.5 does not support unloading a message projection while a live session is using it.

## Tests

With Node.js 24 and PowerShell 7 on Windows, run `npm ci --ignore-scripts` and `npm test`. The suite mounts the actual DSH agent loop and native tools. The wire-format test uses a local OpenAI-compatible fixture and does not require provider credentials.
