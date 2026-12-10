# Raw Mode for DeepSeek Harness

Windows agent preset `raw-mode` (`dsh-raw-mode`). Designed for **DSH 0.2.2-rc.5 on Windows x64** with **PowerShell 7** (`pwsh` on `PATH`) and a normal DSH Desktop/Web composition.

## Install

In DSH, open **Settings → Plugins** and install the bundle by npm package name (`dsh-raw-mode`, using `https://registry.npmjs.org/`), or install the [v0.1.6 release archive](https://github.com/Kannmu/dsh-raw-mode/releases/download/v0.1.6/dsh-raw-mode-0.1.6.tgz). Select **Raw Mode** in a **new session** before sending the first message. If the plugin manager reports that activation requires a reload, restart DSH first. `read_image` is available for models that declare image input support.

For Git installs, copy the full commit SHA for `v0.1.6` from the [release](https://github.com/Kannmu/dsh-raw-mode/releases/tag/v0.1.6) and use `git+https://github.com/Kannmu/dsh-raw-mode.git#<commit>` as the install source.

## Behavior

- The model gets `pwsh` and `read_image`. `pwsh` takes `command` and optional `timeoutMs` and `workdir`. Each call runs in a fresh `pwsh -NoProfile -NonInteractive` process with closed stdin, a hidden console, and the session's standing sandbox policy. The deadline defaults to 120 seconds and caps at 4 hours. `Start-Process` reuses the hidden console by default. Explicit window styles and shell verbs keep their native behavior. Tools in a batch run in order.
- Before the model sees a tool result, Raw Mode writes the full result to `.archived_context/tool-results/<session>/<call>.log` in the session workspace. Long text gets a head/tail preview with about 8 KiB of text including the archive path and command status. The preview gives stderr its own space. `read_image` still sends an image block to the current request.
- Within a request series, messages are append-only. For window pressure, Raw Mode adds the provider's latest uncached, cache-read, and cache-write input counts to the estimate for newly appended content and the output reservation. Without usage in the current series, it estimates the current request. At 75% of the window, it folds older history while keeping up to two complete tool steps. A new human message folds earlier tool history too. Every fold starts a new request series and retains the human and assistant text, workspace instructions, and runtime context.
- Folded tool calls and full results go to `.archived_context/folded/<session>.log`. Both directories contain UTF-8 multiline logs. Look up individual matches with `rg -n -C 5 -- 'search text' <log-path>`. For output that originally consisted of a single long line, add `--max-columns 600`. Lines starting with `<` or a backslash are quoted with one extra backslash to protect record boundaries.
- Folded logs embed the captured output and attachments. Images and files are wrapped Base64 between `[base64]` and `[/base64]` markers. Raw Mode embeds the image bytes stored by `read_image`, which may have been normalized by DSH. After a workspace change, the next human message builds the folded log in the current workspace. Keep full-result files available until their results have been folded. Both directories can contain sensitive data.

## Tests

With Node.js 24 and PowerShell 7 on Windows, run `npm ci --ignore-scripts` and `npm test`. The suite mounts the actual DSH agent loop and native tools. The wire-format test uses a local OpenAI-compatible fixture and does not require provider credentials.
