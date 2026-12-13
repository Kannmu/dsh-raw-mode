# Raw Mode for DeepSeek Harness

`dsh-raw-mode` is a minimal DSH preset exposing exactly two tools: the native `pwsh` shell on Windows or `bash` on macOS/Linux, plus `read_image`. Runtime context is disabled in the persona; the stable prefix stays unchanged across folds.

## Install

Install `dsh-raw-mode` from `https://registry.npmjs.org/`, then choose **Raw Mode** in a new DSH session. The bundle requires DSH 0.2.2-rc.5 or newer.

## Behavior

- Both shell tools expose only `command` and optional integer `timeout_s`. The default is 120 seconds and the maximum is four hours. `timeout_s` is converted to the native deadline internally; obsolete model-side fields are discarded.
- Windows PowerShell starts with closed stdin and synchronizes the current, persisted Machine, and User `Path` values at process launch. Existing entries retain priority, environment variables are expanded, and strict sandbox failures degrade silently.
- Shell output is previewed at 48 KiB total, with 24 KiB from each side of a spill file. During folding, the complete readable spill streams are written to the session log together with the other stream and exit status.
- Context pressure uses a pure input estimate, caps reserved output at 16,384 tokens, and folds at 85% of the remaining window. Ordinary pressure keeps the latest four complete tool steps. A new user message archives old tool steps; context/image overflow retries with one step, then zero steps, with at most two retries per agent step.
- More than 20 inline images or 16 MiB of inline image bytes triggers folding. Archived images are content-addressed under a private `<sessionHash>-files` directory and the log records a local path that `read_image` can reopen. User images are replaced in retained history by an explanatory text block.
- Archives are private, plain-text append-only logs. The session's persisted archive record supplies the cursor, so replay does not scan or repair a custom frame protocol. Each fold adds exactly one current archive marker at its boundary; older markers are projected away.

## Tests

Run `npm ci --ignore-scripts` and `npm test` with Node.js 24. The suite mounts the DSH agent loop and native shell tools, checks the generated schemas and stable prompt, and exercises tool execution, archive replay, spill previews, image handling, and workspace instruction refresh.
