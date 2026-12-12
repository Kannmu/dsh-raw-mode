# Raw Mode for DeepSeek Harness

A Windows x64 preset for DSH **0.2.2-rc.5** and PowerShell 7. Install `dsh-raw-mode` from npm in **Settings → Plugins**, reload if prompted, and select **Raw Mode** in a new session.

## Tools

- `pwsh({ command, timeout_s? })` runs a fresh PowerShell process with no profile, closed stdin and the standing DSH sandbox policy. The timeout defaults to 120 seconds (1–14400). Batched calls run in order.
- `attach({ path })` sends a local file to the model. Paths are relative to the session workspace or absolute. File signatures and container metadata determine the format, not the filename. Unsupported input returns a local tool error. There is no automatic transcription, frame extraction or shell fallback.

Raw Mode checks the selected model at each step. Text-only models get just `pwsh`. Other models inherit DSH's declared inputs. The preset adds image, audio, video and server-side `video_read` for `gpt-6.3-astra` on **`openai-responses`**. Use a provider base URL ending in `/v1` with access to Responses and Files. Keep the normal DSH model settings; no extra modalities or selector changes are needed.

| Input | Transport |
| --- | --- |
| PNG, JPEG, WebP, GIF | DSH image storage and `input_image` on Responses. DSH may resize images. |
| WAV, MP3, M4A, audio WebM, Ogg | `input_audio` with a data URL, or a Files ID if the URL would exceed 50 MiB. Up to 20 minutes per clip, 100 MiB per file, and 64 MiB of decoded audio per request including retained clips. The local check estimates PCM bytes from track metadata. |
| MP4, MOV, WebM video | Files upload with `purpose: user_data`, then `input_video_reference` and `video_read` with `execution: server`. The model chooses what to inspect. |

Media goes to the configured provider. Uploaded IDs are reused within the session, never written to the journal, and deleted on session disposal or plugin unload. Deletion is best effort: a crash or an unavailable provider can leave remote files behind.

## Local history

Long PowerShell results get a 32 KiB preview and a link to the full UTF-8 log. Short results are archived when history folds. A new human message, 85% context pressure, more than 20 images, or more than 16 MiB of stored images can trigger a fold. Pressure folds keep the last two complete tool steps.

Logs and deduplicated attachments live under `<system-temp>/dsh-raw-mode/<sha256-of-session-id>/`. Search `*.log` with `Select-String` or `rg`; reopen supported files with `attach`. Archives may contain sensitive data and can be removed by the OS.

## Development

On Windows with Node.js 24, `pwsh` and `rg` on `PATH`, run `npm ci`, `npm test`, then `npm run build` (type-check and pack into `artifacts/`). Tests mount the real DSH loop and pi-ai adapter against local HTTP fixtures. No provider credentials are required. The request-scoped pi-ai integration in `src/responses.js` is specific to the pinned DSH version.
