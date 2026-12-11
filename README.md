# Raw Mode for DeepSeek Harness

Windows agent preset `raw-mode` (`dsh-raw-mode`). Designed for **DSH 0.2.2-rc.5 on Windows x64** with **PowerShell 7** (`pwsh` on `PATH`) and a normal DSH Desktop/Web composition.

## Install

In DSH, open **Settings → Plugins** and install the bundle by npm package name (`dsh-raw-mode`, using `https://registry.npmjs.org/`), or install a packaged `.tgz` directly. Select **Raw Mode** in a **new session** before sending the first message. If the plugin manager reports that activation requires a reload, restart DSH first. `read_image` is available for models that declare image input support.

For Git installs, use `git+https://github.com/Kannmu/dsh-raw-mode.git#<commit>` with the full SHA of the desired commit.

## Behavior

- The model gets `pwsh` and `read_image`. `pwsh` takes `command` and optional integer `timeout_s` (1–14400 seconds, only to override the 120-second default). Each call runs in a fresh `pwsh -NoProfile -NonInteractive` process with closed stdin, a hidden console, and the session's standing sandbox policy. `Start-Process` reuses the hidden console by default. Explicit window styles and shell verbs keep their native behavior. Tools in a batch run in order.
- A long result gets a head/tail preview with a separate stderr allowance (32 KiB for the PowerShell preview, plus the log link and status). Only truncated results are logged immediately. Short results, including denials and cancellations, are logged when the session folds. `read_image` results remain inline as images.
- Within a request series, messages are append-only. A fold can start on a new human message, at 85% of the context window, or when the active request would contain more than 20 inline images or more than 16 MiB of stored inline-image bytes. For window pressure, Raw Mode uses the provider's latest uncached, cache-read, and cache-write input counts plus an estimate for new content and the output reservation; without a usage sample, it estimates the request. Pressure folds keep the two most recent complete tool steps when available. Folds retain human and assistant text, workspace instructions, and runtime context, and start a fresh request series.

## Session archives

```text
<system-temp>/dsh-raw-mode/<sha256-of-session-id>/
  0004-pwsh.log
  0012-read_image.log
  0018-user.log
  files/
    <sha256>.png
    <sha256>.zip
```

Each archived tool call and its result share one UTF-8 log. Log names use zero-padded session event numbers, so gaps are normal. Logs are published atomically and never merged into a second archive. Output is written as-is: no line escaping, record framing, or Base64 encoding of attachments. Attachment entries contain a local path and brief metadata. Files are stored byte-for-byte; images use the bytes stored by DSH, which may have normalized the source. Identical attachments share one binary per archive directory.

Folding reuses existing logs and saves only uncaptured results and attachments not already logged. Its notice points to the archive directory. New archives are independent of the workspace. Older archives stay where they were created and may still be listed in the notice. Raw PowerShell streams are used when still available; after a restart, unlogged results are recovered from the session journal. The operating system may clean up files in its temporary directory.

To search a directory, run `rg -g '*.log' -- 'search text' <archive-dir>` from `pwsh`, or use PowerShell's `Select-String` on its `.log` files. Use `read_image` with the path in an `[image]` entry to reopen the image. Archives contain full output and attachments and may contain sensitive data.

## Repository layout

- `src/`: preset entry point, history archiving, and output previews.
- `config/`: DSH bundle patch, located via `dsh.bundle.patch` in `package.json`.
- `assets/`: plugin icon, available through the package's `./icon` export.
- `locale/`: English and Chinese plugin metadata. Keep it at the package root for DSH's bundle-detail lookup.
- `test/`: integration tests.
- `artifacts/`: local npm tarballs (ignored by Git). To build one there, run `New-Item -ItemType Directory -Force artifacts` followed by `npm pack --pack-destination artifacts`.

## Tests

With Node.js 24, PowerShell 7, and ripgrep (`rg` on `PATH`) on Windows, run `npm ci --ignore-scripts` and `npm test`. The suite mounts the actual DSH agent loop and native tools and checks both image pressure limits, archive replay, and reopening an archived image. The wire-format test uses a local OpenAI-compatible fixture and does not require provider credentials.
