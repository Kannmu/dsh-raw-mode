# Raw Mode for DeepSeek Harness

Windows agent preset `raw-mode` (`@local/dsh-raw-mode`). Designed for **DSH 0.2.2-rc.5 on Windows x64** with **PowerShell 7** (`pwsh` on `PATH`) and a normal DSH Desktop/Web composition.

## Install

In DSH, open **Settings → Plugins**, install the bundle from the [v0.1.0 release archive](https://github.com/Kannmu/dsh-raw-mode/releases/download/v0.1.0/local-dsh-raw-mode-0.1.0.tgz), then select **Raw Mode** in a **new session** before sending the first message. If the plugin manager reports that activation requires a reload, restart DSH first. `read_image` is available for models that declare image input support.

For Git installs, copy the full commit SHA for `v0.1.0` from the [release](https://github.com/Kannmu/dsh-raw-mode/releases/tag/v0.1.0) and use `git+https://github.com/Kannmu/dsh-raw-mode.git#<commit>` as the install source. This package is not published to npm.

## Behavior

- Only native `pwsh` and `read_image` are presented to the model. PowerShell runs synchronously, with a 120-second default deadline and a 4-hour cap for explicit `timeoutMs`. It uses DSH's working directory, sandbox, and managed subprocess tree. The preset does not grant or approve escalation.
- Each stream spills above 32 KiB. The model gets an ANSI-free UTF-8 head/tail preview and the native spill path; the spill file retains the original bytes and is subject to OS temporary-file cleanup.
- Within a turn, requests extend the previous history without rewriting it. If estimated context reaches roughly 85%, Raw Mode deterministically folds older tool history while keeping up to two complete tool steps. On the next human message (including after Stop), earlier tool calls/results and removed image references go to one JSONL file per session under `$env:DSH_PROFILE_DIR\raw-mode\archive`. Previous human and assistant text is preserved verbatim. The original DSH session journal is not deleted or rewritten.
- Archives are local plaintext and can contain sensitive output. Images are archived by reference, not copied from the DSH attachment store. Keep the bundle enabled when resuming a Raw Mode session; DSH 0.2.2-rc.5 does not support unloading a message projection while a live session is using it.

## Tests

With Node.js 24 and PowerShell 7 on Windows, run `npm ci --ignore-scripts` and `npm test`. The suite mounts the actual DSH agent loop and native tools. The wire-format test uses a local OpenAI-compatible fixture and does not require provider credentials.
