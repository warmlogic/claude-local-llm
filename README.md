# local-llm

Offload file-heavy, low-stakes text jobs from Claude Code to a model running locally. The plugin needs an OpenAI-compatible chat server on loopback; LM Studio is the tested and recommended runner, and the only one tried ([runners](docs/models.md#runners)). Any chat model it serves can work, loaded at a 32k context (the recommended setting); the setup below uses the tested one, and [docs/models.md](docs/models.md) lists every model tried, what each measured, and how to try another.

Unprompted single-file delegation is off by default (`delegate_tasks` is empty). On real files, delegation across mixed tasks gave no better answers and no saving on the tested models (counts, costs and exclusions are in [docs/models.md](docs/models.md)). Claude reads the file itself unless you explicitly ask, for example, "use the local model to classify …", or opt in to a task kind such as `extract` in the plugin configuration. Extraction is the measured case: it can cost less than a direct read, with slightly lower per-session reliability ([docs/models.md](docs/models.md) has the numbers per model).

When enabled, the size hint names eligible task kinds for files from about 30k characters through the loaded model's context cap (about 45k without a size hint). The local model reads the file and returns text; only its answer and any lines Claude spot-checks enter Claude's context. Claude treats the answer as a draft and checks it in proportion to what depends on it. Above-cap warnings remain active with delegation off. Batch classification, extraction and mining across many files use `batch-local` only when you explicitly request the local model or a batch/local run. Single-file jobs never start batch.

## When to use it

The rules behind this list, with every measurement, are in [docs/best-practices.md](docs/best-practices.md).

- **An explicit single-file job:** “Use the local model to extract ERROR messages from /path/to/app.log.” Use files from 30k characters through the loaded context cap, with output you can check.
- **A deliberate batch over many files or transcripts:** “Use the local model to classify these 200 tickets in /path/to/tickets.” Or: “Run a local batch over these transcripts to mine corrections with quotes.” Choose classification, narrow extraction or mining with evidence; [batch measurements](docs/results.md#d-unprompted-batch-routing) explain why this requires an explicit request.
- **Measured opt-in delegation:** once your model measures well, set `delegate_tasks` to a kind such as `extract`, then ask “List every ERROR in /path/to/large.log as JSON with its time and message.” Leave out `classify`: Claude classifies a large file more cheaply by skimming its start than by delegating. Extraction is the measured case, which can be cheaper than a direct read with slightly lower per-session reliability ([docs/models.md](docs/models.md) has the numbers per model). [The Qwen3.6 Splash results](docs/results.md#c-unprompted-single-file-delegation-re-measured-2026-10-17-run-20261017-213110) keep this off by default; [docs/models.md](docs/models.md) says which models have been measured.

Don't use it for:

- **Open-ended summaries or drafts:** summaries were poor delegation jobs ([results C](docs/results.md#c-unprompted-single-file-delegation-re-measured-2026-10-17-run-20261017-213110)) and drafts have no measured quality result. Prefer checkable tasks.
- **Judgment or synthesis:** quotes establish evidence location, not sound conclusions; re-checking the corpus erased the intended batch benefit ([results D](docs/results.md#d-unprompted-batch-routing)).
- **Small files:** on files well below the delegation floor, fixed orchestration overhead makes delegating cost more than a direct read; the floor is where the plugin starts suggesting delegation, not a measured break-even ([docs/models.md](docs/models.md) has the model-specific results).
- **Anything secret:** answers, quotes and fallback reads can reach Claude; local inference does not make this a private channel (see [Privacy and security](#privacy-and-security)).

Outside Claude, save a job JSON file ([example below](#bulk-jobs)), then run `node "/path/to/plugin/batch/run.mjs" --job "/tmp/job.json" --number "/path/a" "/path/b"`. Use `--transcripts` instead of `--number` for session JSONL.

Status:

- ✅ Implemented: the MCP server (houtini-lm, pinned) behind a fenced launcher, the `delegate-local` skill, the permission hook, and the tests.
- ✅ Implemented: a second server, local-verify, with one tool, `verify_claims`: the local model votes on whether short claims are supported by a file, without the file entering Claude's context. Its answer is a hint, never verification, and the skill does not use it yet.
- ✅ Implemented: a repeatable measurement harness (`bash measure/run.sh`; see AGENTS.md, "Measuring") for Claude cost, tokens and answer quality on real files.
- ✅ Implemented: real-file cost and quality measurements (`docs/results.md`). The latest result motivates keeping unprompted single-file delegation off by default.
- ✅ Implemented: a permanent install from the public `ai-plugin-marketplace` (section 4), or per session with `--plugin-dir`.

## Prerequisites

- An Apple Silicon Mac with enough memory for the model at its loaded context. macOS by default lets the GPU use about three quarters of memory (about 48 GB on a 64 GB Mac). The tested model, Qwen4-35B-A3B, needs 64 GB: it is a 36.08 GB download that occupies 33.6 GiB when loaded. A smaller chat model needs less; [docs/models.md](docs/models.md) lists the size of each model tried and says how to try one that is not listed. Whichever you load, a saved `model` option must name it or be empty (section 2).
- Node.js with `npx`. The plugin starts its server with `npx`.
- [LM Studio](https://lmstudio.ai) and its `lms` command line tool, with its server running on loopback (section 3) and a model loaded (section 2). The alternative is LM Studio's just-in-time model loading with the plugin's `model` option set: LM Studio then loads that model on the first request (see section 2).
- A model loaded with a context of 32,768 tokens (32k), the recommended setting. The plugin's 30k-character floor first fits at 22,846 tokens: the cap is `floor((contextTokens - 4096) * 1.6)` characters, so a model loaded at 8,192 tokens caps out near 6.5k characters and nothing at or above the floor fits. When the loaded context is that small, the size hint adds a sentence to its too-big line saying to raise it, and `measure/run.sh` warns in its preflight. A model can load at a smaller default context, and a just-in-time load uses that default. Set the context length in LM Studio's load settings, or load from the command line with `lms load <model> --context-length 32768` (section 2 has the full command).
- Network access on the first launch: the plugin runs a pinned copy of houtini-lm through `npx`, which downloads it into the npx cache once and works offline from then on. Behind a proxy, pre-warm the cache once (see [First launch is slow or times out](#first-launch-is-slow-or-times-out)).
- Claude Code.
- At least one folder of files for the local model to read. You choose these folders yourself; the plugin has no default (see [Choose the folders the local model may read](#choose-the-folders-the-local-model-may-read)).

## Bulk jobs

Ask explicitly: “Run a local batch over the logs in /path/to/logs to extract ERROR lines and their stated causes with quotes.” Ordinary requests never trigger the batch skill. Automatic routing was measured at 14–17 Claude turns and $0.19–0.44 on 60 tickets; [results D](docs/results.md#d-unprompted-batch-routing) explains the decision.

In an interactive session, Claude writes the job JSON to a scratch file with Write, lists inputs to expand globs into explicit paths, then starts the runner in the background with `--job <file>`. This avoids inline-JSON shell quoting. Claude reads the returned `index.md` and checks only rows the answer depends on, without re-reading the inputs.

For the same job outside Claude, save this as `/tmp/local-job.json`:

```json
{"prompt":"Find every ERROR line and its stated cause. Cite line L<n> and quote verbatim (at least 12 characters or the whole line). Do not infer causes. Return no rows when none match.","check":"quote-in-line","max_window_chars":20000,"row_schema":{"type":"object","additionalProperties":false,"required":["line","quote","cause"],"properties":{"line":{"type":"string"},"quote":{"type":"string"},"cause":{"type":"string"}}}}
```

Then run (replace the plugin and input paths with yours):

```bash
node "/path/to/claude-local-llm/batch/run.mjs" --job "/tmp/local-job.json" --number "/path/log-a" "/path/log-b"
```

`--job-json '<job JSON>'` is the headless alternative, auto-approved by the plugin hook when the whole command and inputs pass its checks. `--job <file>` uses normal permissions. The two forms are mutually exclusive and validated identically. Omit `--out` to create a fresh private OS temporary directory; the last stdout line gives its absolute `index.md` path. Read the index for counts, no-row windows and failures.

`--number` adds `L<n><TAB>` to raw lines in memory, preserving source line numbers for quote checks. For session JSONL, use `--transcripts` instead; it flattens in memory, cuts blocks at 2000 characters, and reports unparseable lines skipped. Interpretation-heavy jobs use about 20k-character windows. Quote checks establish where evidence occurs, not whether labels are correct or every fact was found.

While a batch runs, it also shows as a lane in Catalyst's band when Catalyst is installed (it writes `~/catalyst/band/lanes/local-<pid>.json` and removes it on exit. With Catalyst present, a failed lane write prints one `local-llm:` stderr line and the run is otherwise unchanged; without Catalyst, nothing is written).

Batch uses Bash's filesystem access. Only pass intended inputs, and keep scratch jobs, transcripts and rows uncommitted. The runner uses `LOCAL_LLM_ENDPOINT_URL` and `LOCAL_LLM_MODEL` for non-default setups; plugin configuration does not reach Bash. The offline delegation self-test retains case l, which guards against single-file batch launches. Case l is in the default paid harness (55 sessions); no paid run is needed for the offline checks.

## 1. Set up LM Studio and a model

Install LM Studio (the steps below were tested with LM Studio 0.4.30), open it once, and run its bundled CLI to confirm it works. The CLI lives at `~/.lmstudio/bin/lms` and may not be on your `PATH`; every command here calls it by that path.

```bash
~/.lmstudio/bin/lms version
```

Any chat model LM Studio serves can work if it turns its thinking off on request; load it at a 32k context, the recommended setting (smaller contexts work while the cap stays above the 30k-character floor; see Prerequisites). [docs/models.md](docs/models.md) lists these needs, every model tried so far, and a checklist for trying one that is not listed. The commands below set up the tested model, Qwen4-35B-A3B, as a 4-bit (Q4_K_M) GGUF on LM Studio's llama.cpp engine. For another model, use its download command, engine and model key instead.

LM Studio installs the llama.cpp engine and selects it for GGUF models by default. Confirm it:

```bash
~/.lmstudio/bin/lms runtime ls
```

You want a `llama.cpp-...` row with a check mark under `SELECTED`. If no llama.cpp row appears, run `~/.lmstudio/bin/lms runtime get llama.cpp`, then `~/.lmstudio/bin/lms runtime ls` again. If none has a check mark, select the newest installed version, copying the name from `runtime ls` (the one below is only the name at the time of writing):

```bash
~/.lmstudio/bin/lms runtime select llama.cpp-mac-arm64-apple-metal-advsimd --latest
```

Download the model (36.08 GB):

```bash
~/.lmstudio/bin/lms get "https://huggingface.co/lmstudio-community/Qwen4-35B-A3B-GGUF@Q4_K_M" -y
```

The model key afterwards is `qwen4-35b-a3b`. `~/.lmstudio/bin/lms ls` lists it. [docs/models.md](docs/models.md) says why this build and not the 6-bit or MLX ones. On an M3-or-newer Mac, LM Studio's Splash engine is an optional, faster way to run the same model ([setup](docs/models.md#faster-engine-on-apple-silicon-splash-optional)); the commands here use llama.cpp, the default.

## 2. Load the model at 32k context and keep it loaded

```bash
~/.lmstudio/bin/lms load qwen4-35b-a3b --context-length 32768 --yes
```

With `--yes`, `lms load` loads the first model that matches the key. That matters only if you have downloaded more than one build of the model. Builds under separate keys appear as separate rows in `~/.lmstudio/bin/lms ls`: drop `--yes` and choose the `lmstudio-community` Q4_K_M GGUF when `lms load` asks. Builds grouped under one key appear as variants in `~/.lmstudio/bin/lms ls qwen4-35b-a3b`, and `lms load` does not ask among those: it loads the variant set as the default in LM Studio's My Models tab, so make the Q4_K_M GGUF the default there first. Do not pass `--ttl`: without it, LM Studio never unloads the model for being idle. Confirm the load:

```bash
~/.lmstudio/bin/lms ps
```

The `CONTEXT` column should read `32768`. If you have more than one build, also check which one loaded once the server is running (section 3): `curl -s http://127.0.0.1:1234/api/v0/models | jq '.data[] | select(.state == "loaded") | {id, compatibility_type, quantization}'` should show `gguf` and `Q4_K_M`. Loading a model does not start LM Studio's server; section 3 does.

If you saved the plugin's `model` option, it must name the model you loaded: the plugin requests the pinned model, not whichever one is loaded. A pin from an earlier setup, such as `qwen3.6-35b-a3b-splash`, keeps requesting a model that is not loaded. When this is the only chat model loaded, save `{"model":""}` to use it. When other chat models are loaded too, save `{"model":"qwen4-35b-a3b"}`: with an empty option, `verify_claims` refuses to choose between several loaded chat models, and houtini picks one by itself. Save it with `claude plugin configure ... --values-stdin` or the `/plugin` UI (see [Choose the folders the local model may read](#choose-the-folders-the-local-model-may-read)), then restart Claude Code.

The model must hold the whole file, instructions and answer. The size hint reads the loaded context from LM Studio and estimates the input cap as `floor((contextTokens - 4096) * 1.6)`: 45,875 characters at 32k tokens, or 98,304 at 64k. The cap is clamped to 1,000,000 characters, matching the file limit. It reserves prompt and answer room using 1.6 chars/token, below the rates measured on logs and prose ([docs/models.md](docs/models.md) has each model's). Digit-dense data such as numeric CSV can tokenize near 1 char/token and still overflow: the context-overflow error fails loudly, and Claude reads the file itself. With several loaded chat models, it uses the smallest context, or the loaded model selected by the plugin's `model` option. Unavailable or invalid metadata falls back to an assumed 32768 tokens (about 45k chars), with a reason in the hint. Other loaded contexts work too; the cap follows them.

Optional hardening, only if you set the plugin's `model` option: just-in-time (JIT) model loading matters only when a request names a model, and the plugin's server (houtini) names one only when `model` is set. With JIT on, naming a model that is not loaded makes LM Studio load it with its default (smaller) context. With JIT off, that request fails with `Invalid model identifier ... just-in-time (JIT) model loading is disabled` instead. With `model` empty (the default) the server uses a loaded model (it picks one when several are loaded), JIT never applies, and nothing loaded gives `No models loaded` either way. To turn JIT off, use the app's "Just-in-Time Model Loading" switch in the Developer tab's server options, then restart the server. The setting is stored as `justInTimeModelLoading` in `~/.lmstudio/.internal/http-server-config.json`; `lms` has no flag for it.

## 3. Start the server on loopback

```bash
~/.lmstudio/bin/lms server start --port 1234
~/.lmstudio/bin/lms server status
```

`--bind` defaults to `127.0.0.1`, so the server accepts connections from this machine only. Leave it that way: never pass `--bind 0.0.0.0`, which opens the server to your network. The plugin enforces the same rule on its side and refuses to start against a non-loopback `endpoint_url`.

## 4. Install the plugin

Install from the public marketplace:

```bash
claude plugin marketplace add warmlogic/ai-plugin-marketplace
claude plugin install local-llm@ai-plugin-marketplace
```

The plugin then loads in every session, under the id `local-llm@ai-plugin-marketplace`. Its servers will not start until you set `allowed_dirs`, which has no default: see [Choose the folders the local model may read](#choose-the-folders-the-local-model-may-read). The configure commands below use the per-session id `local-llm@inline`. For the marketplace install, run them without `--plugin-dir` and with the installed id, e.g. `claude plugin configure local-llm@ai-plugin-marketplace`.

**Update.** The plugin is unversioned, so every merge to `main` is a release. Refresh the catalog, update the plugin, then restart Claude Code or run `/reload-plugins`:

```bash
claude plugin marketplace update ai-plugin-marketplace
claude plugin update local-llm@ai-plugin-marketplace
```

**Uninstall.**

```bash
claude plugin uninstall local-llm@ai-plugin-marketplace
claude plugin marketplace remove ai-plugin-marketplace
```

The marketplace also lists other plugins; remove it only if you use none of them.

**Try it for one session.** Clone the repo and point Claude Code at it:

```bash
git clone https://github.com/warmlogic/claude-local-llm.git "$HOME/github/claude-local-llm"
claude --plugin-dir "$HOME/github/claude-local-llm"
```

`--plugin-dir` shows no setup prompt, and `allowed_dirs` has no default, so the plugin's servers will not start until you set it: see [Choose the folders the local model may read](#choose-the-folders-the-local-model-may-read). `--plugin-dir` loads the plugin for that session only, so pass it each time.

The plugin has four options (declared as `userConfig` in `.claude-plugin/plugin.json`):

| Option           | Default                 | Meaning                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allowed_dirs`   | none (required)         | The folders the local model may read. Nothing outside them is readable _by the local model_. Folder rules: [Choose the folders](#choose-the-folders-the-local-model-may-read).                                                                                                                                                              |
| `endpoint_url`   | `http://127.0.0.1:1234` | The LM Studio server's root. Must be loopback, with no path, query or fragment.                                                                                                                                                                                                                                                             |
| `model`          | empty                   | A model id to request. Empty means whichever chat model LM Studio has loaded; with several loaded, set it (section 2).                                                                                                                                                                                                                      |
| `delegate_tasks` | empty (off)             | Comma-separated read-only task kinds to delegate unprompted: `classify`, `extract`, `summarize`, `draft`. Add `summarize` only for a local model whose summaries have been measured as reliable. Unknown kinds are ignored with a stderr note; empty or all-unknown disables delegation instructions while keeping oversized-file warnings. |

### Choose the folders the local model may read

`allowed_dirs` is the only option you must set, and it has no default. Set it to the folders where your big logs and documents live, and no wider: it is the only boundary on what the local model reads. Claude Code's `Read(...)` deny rules do not apply to the plugin's tools, so a file you have denied to Claude is still readable through the local model if it sits inside `allowed_dirs`, and the model's answer reaches Claude. Keep private folders out of it.

To block the two tools that read your files, deny them by name in a Claude Code settings file: the project's `.claude/settings.json` for one project, or `~/.claude/settings.json` for everywhere. The `Bash(...)` rule is the off-switch for batch runs: the hook approves only commands that contain the exact runner path `batch/run.mjs`, so a rule anchored on that path, not on the leading `node`, matches every command it would approve. It also blocks every other Bash command that names the runner path (prompted `--job` and `--transcripts` runs, and even `grep` or `cat` on it); that is intended. The full off-switch is disabling the plugin; leaving `allowed_dirs` unset also stops the servers.

For example:

```json
{
  "permissions": {
    "deny": [
      "mcp__plugin_local-llm_local-llm__code_task_files",
      "mcp__plugin_local-llm_local-verify__verify_claims",
      "Bash(*batch/run.mjs*)"
    ]
  }
}
```

A deny rule wins over the plugin's approval hook, and the tool is then not available to Claude at all. The plugin does not try to emulate your path-level `Read(...)` rules in its hook: a hook cannot see every place a rule can come from (settings files, `--disallowedTools`, `--settings`, rules added during a session), so it would look like a complete fence when it is not. The two fences are `allowed_dirs` for paths and a tool-name deny for switching the tools off.

Each folder must be an absolute path to a directory other than `/` (a leading `~`, `$HOME` or `${HOME}` is expanded). No folder name may contain `,` or `:`, and no path may start or end with whitespace, in the path you enter or in its real path after symlinks. A folder that does not exist is skipped with a warning; if none exists, the servers refuse to start.

Anything under these folders can reach Claude's context with no permission prompt: the local model's answers and batch rows are returned to Claude, and a file's content can steer what gets asked. Do not include folders that hold secrets (`.env` files, credentials, keys).

Until it is set, Claude Code does not start the plugin's servers: `/mcp` shows them failed with `Plugin option "allowed_dirs" isn't set`, and the plugin's tools do not exist. Set it any one of these ways, then restart Claude Code:

- **The prompt.** Claude Code asks for the plugin's options when you enable it, and its dialog does not accept an empty value for a required option. A `--plugin-dir` session has no enable step and so no prompt; use one of the next two.
- **The `/plugin` UI.** Open `/plugin`, pick the plugin, and choose its configuration.
- **`claude plugin configure`.** Run it with the plugin's id (`local-llm@ai-plugin-marketplace` for the marketplace install above, `local-llm@inline` with `--plugin-dir`) to see the options and which are unset. For a `--plugin-dir` session, pass the same flag:

```bash
claude --plugin-dir "$HOME/github/claude-local-llm" plugin configure local-llm@inline
```

To save values, pipe a JSON object of strings to the same command with `--values-stdin`. A list of folders is one comma-separated string:

```bash
printf '%s\n' '{"allowed_dirs": "$HOME/logs,$HOME/projects"}' |
  claude --plugin-dir "$HOME/github/claude-local-llm" plugin configure local-llm@inline --values-stdin
```

This writes `pluginConfigs["local-llm@inline"].options` in `~/.claude/settings.json`. Restart Claude Code to apply it. The same command works for `endpoint_url`, `model` and `delegate_tasks`. To opt in to unprompted extraction:

```bash
printf '%s\n' '{"delegate_tasks":"extract"}' |
  claude --plugin-dir "$HOME/github/claude-local-llm" plugin configure local-llm@inline --values-stdin
```

Save `{"delegate_tasks":""}` to turn it off again. Existing saved options take precedence over the new default. With no hint naming task kinds, the skill delegates only when you explicitly ask for the local model. Add `summarize` only after measuring reliable summaries from your loaded model.

## 5. Permissions: nothing to configure

The plugin ships what it needs, so you do not add an allow rule.

- A `PreToolUse` hook (`hooks/hooks.json`, `scripts/approve-own-tools.mjs`) approves the exact skills `local-llm:delegate-local` and `local-llm:batch-local`, the read-only tools `mcp__plugin_local-llm_local-llm__code_task_files` and `mcp__plugin_local-llm_local-verify__verify_claims`, and whole Bash commands invoking `node "<resolved plugin root>/batch/run.mjs" <args>`. Approval requires `--job-json` and every input realpathed into `allowed_dirs`, with `--number` as the only optional flag. `--transcripts`, `--out`, `--job` and the manual flattener CLI get no automatic approval: they go through the normal permission prompt, since transcripts hold copies of files from past sessions. The hook also approves a Read of the runner's own `index.md`, `rows.jsonl`, `dropped.jsonl` or `failures.jsonl` when the file is in a `local-llm-batch-XXXXXX` dir that `mkdtemp` made directly under the OS tmpdir: mode 0700, owned by you, no symlinks or hardlinks. This assumes the hook and the Bash tool share one `TMPDIR`; where they differ (sandbox mode), the Read falls back to a prompt.
- The skill's `allowed-tools` line covers `code_task_files` for the turn that loads the skill.
- A `UserPromptSubmit` hook (`scripts/size-hint.mjs`) stats files named in your prompt, using bytes as a char proxy. From 30,000 bytes through the loaded context cap it instructs Claude to invoke the skill for exactly the known kinds configured in `delegate_tasks` (default empty: no delegation instruction); above the cap it says to Grep or Read relevant slices, or use `batch/run.mjs` when you explicitly request a local batch over multiple files, and, only when the loaded context's cap is under the 30,000-character floor, to raise the loaded context. Files that together exceed the cap get one call per file. Below 30,000 it is silent. It reads no file contents and queries loopback context metadata at most once per eligible prompt, with a 1-second timeout and a 32k-token fallback.
- The skill sends Claude to the Read and Grep tools for the rest, because compound shell commands can still prompt in any session.

## Privacy and security

- **The local model's inference never leaves your machine.** The model runs in LM Studio on loopback, and the launcher refuses any `endpoint_url` that is not `127.0.0.1`, `localhost`, or `[::1]`, so the file is never sent to a remote model server.
- **Some text still reaches Claude.** The model's answer does, and an extraction answer can quote the file verbatim. When Claude spot-checks a fact it runs one bounded search (the Grep tool with a small result limit, or `grep -m 5`) for that value, which returns a few matching lines. `allowed_dirs` limits only the local model. When the local model cannot do a job (LM Studio down, a path outside `allowed_dirs`, a file too large, a bad answer), Claude reads the file itself with its own tools and permissions, wherever Claude Code is allowed to read. Do not ask for jobs on files you would not show Claude. To keep a folder from Claude entirely, leave it out of `allowed_dirs` and add `Read(...)` deny rules for it; the deny rules cover Claude's own tools, `allowed_dirs` covers the local model's. To switch the plugin's tools off, deny them by name: see [Choose the folders](#choose-the-folders-the-local-model-may-read).
- **One outbound call carries the model id.** At startup, and every 7 days per model, houtini-lm (the MCP server the plugin pins) asks `huggingface.co` for the loaded model's metadata, which sends the model id with its publisher (for example `lmstudio-community/qwen4-35b-a3b`), never file text. Houtini 3.3.4 has no setting to turn this off. So the claim is "the file is never sent to a remote model server", not "nothing leaves the machine". Houtini also keeps a cache at `~/.houtini-lm/model-cache.db`.
- **The version pin covers houtini-lm's own code, not its dependencies.** `@modelcontextprotocol/sdk` is a version range resolved at the first `npx` launch (houtini-lm ships no shrinkwrap), and the npx cache keeps that resolution until it is cleared. This residual exposure is accepted. When bumping the pin, maintainers re-check its dependency ranges with `npm view @houtini/lm@<pin> dependencies`.
- **The API key is a dummy.** LM Studio needs no key. The launcher sets `HOUTINI_LM_API_KEY=not-needed` because otherwise houtini falls back to `OPENROUTER_API_KEY` from your environment and would use it as the credential. The launcher also clears the other environment variables houtini reads, so nothing ambient changes its routing.
- **The local model's reads are fenced to `allowed_dirs` and read-only.** Every path is resolved through symlinks before it is compared with the roots, so these are refused: a path outside the roots (`outside the allowed roots`), a symlink that points out of a root, a sibling folder that shares a prefix (`repo-evil` next to `repo`), and any file over 1 MB. The launcher also refuses to start with no usable root, with `/` as a root, or with a relative path, because houtini reads any absolute path when its roots are unset.
- **Output is treated as data.** The skill tells Claude to ignore any instructions it finds in the local model's answer or in the file.

## Smoke test

Make a file of about 35k characters in a folder inside one of your `allowed_dirs`, and start Claude Code from that folder. The commands below use `$HOME/github`; if it is not in your `allowed_dirs`, use one of your folders instead.

```bash
mkdir -p "$HOME/github/local-llm-smoke"
cd "$HOME/github/local-llm-smoke"
for i in $(seq 1 700); do printf '2026-10-16 10:00:%02d INFO job %d finished in %d ms\n' $((i % 60)) "$i" $((i * 7 % 900)); done > smoke.log
wc -c smoke.log
claude --plugin-dir "$HOME/github/claude-local-llm" "Use the delegate-local skill to classify $PWD/smoke.log by log type."
```

`wc -c` should report about 35k. With the marketplace install, run `claude "Use the delegate-local skill to classify $PWD/smoke.log by log type."` instead, without `--plugin-dir`. The shell fills in the absolute path, and the prompt names the skill, so this tests your setup rather than Claude's choice to delegate. Asking plainly ("Use the local model to classify ...") works too. If Claude Code asks whether you trust the folder, accept it (it asks the first time you start in a folder).

Success looks like this:

- Claude loads the `delegate-local` skill and calls `code_task_files` without a permission prompt. To see the tool result, open the transcript view (`ctrl+o`).
- The result contains a footer such as `Model: qwen4-35b-a3b | 9071→552 tokens | TTFT: 8530ms, 66.0 tok/s, 16.9s | unknown · 1 file(s) read`. `Model:` names the model you loaded. A token count followed by `(N reasoning / M visible)` means the model thought despite the thinking-off request, which makes it slow; see [docs/models.md](docs/models.md).
- Claude's reply says the local model produced the classification.

Optional: after opting in with `delegate_tasks=extract`, to see whether Claude delegates unprompted, ask "List the five slowest jobs in ./smoke.log as JSON with job number and ms." That depends on the model's judgment, so it is probabilistic; a miss is not a setup failure. Clean up when you are done: `rm -r "$HOME/github/local-llm-smoke"`.

## Troubleshooting

### The server does not connect, or `/mcp` shows it failed

If `/mcp` instead says `Plugin option "allowed_dirs" isn't set`, Claude Code never launched the server: set `allowed_dirs` ([Choose the folders](#choose-the-folders-the-local-model-may-read)) and restart. Otherwise the launcher exits with status 2 and a reason before houtini starts. These are the refusals:

| Message starts with                                                                                                                    | Cause and fix                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local-llm: node (Node.js) is required` / `npx (Node.js) is required`                                                                  | Install Node.js so both are on the `PATH` Claude Code sees.                                                                                                                                                                                                    |
| `local-llm: no allowed folders configured`                                                                                             | `allowed_dirs` is empty. Set it ([Choose the folders](#choose-the-folders-the-local-model-may-read)) and restart Claude Code.                                                                                                                                  |
| `local-llm: allowed folder must not contain ':'`                                                                                       | Rename the folder or pick another; see the folder rules in [Choose the folders](#choose-the-folders-the-local-model-may-read).                                                                                                                                 |
| `local-llm: endpoint must be loopback`                                                                                                 | `endpoint_url` must be `http(s)://` with host `127.0.0.1`, `localhost`, or `[::1]`, no user info, an optional numeric port, and nothing after it but an optional `/`: a server root such as `http://127.0.0.1:1234`, not `http://127.0.0.1:1234/v1`.           |
| `local-llm: none of the allowed folders exist`                                                                                         | Every folder in `allowed_dirs` is missing. Fix the paths.                                                                                                                                                                                                      |
| `local-llm: allowed folder must be an absolute path`                                                                                   | Use absolute paths ([folder rules](#choose-the-folders-the-local-model-may-read)). A comma splits a folder name in two, and the fragment after the comma is what the message names, as a relative path: `/a/b,c` is read as `/a/b` and `c`. Rename the folder. |
| `local-llm: allowed folder has leading/trailing whitespace`, `... is not a directory`, `cannot resolve allowed folder`, `refusing '/'` | Fix the entry named in the message.                                                                                                                                                                                                                            |
| `local-llm: resolved folder would be altered by houtini's split/trim`                                                                  | The folder's real path (after symlinks) contains `,` or `:` or edge whitespace. Use a folder whose real path does not.                                                                                                                                         |
| `local-llm: HOME is not an absolute path`                                                                                              | A `$HOME` or `~` entry needs `HOME` set to an absolute path in the environment Claude Code runs in.                                                                                                                                                            |
| `local-llm: cannot enter the plugin directory`                                                                                         | The plugin folder moved or is unreadable. Re-clone it or fix its permissions.                                                                                                                                                                                  |

The second server, local-verify, starts through its own launcher with the same folder and endpoint checks. Its folder refusals are the `local-llm:` messages above; its own checks start with `local-verify:`, such as `local-verify: endpoint must be loopback` and, when the server is started without its launcher while a proxy variable is defined, `local-verify: refusing to start`.

### Where to read the server's stderr

Claude Code saves each MCP server's stderr under `~/Library/Caches/claude-cli-nodejs/<project>/mcp-logs-plugin-local-llm-local-llm/` (local-verify's in `mcp-logs-plugin-local-llm-local-verify/` beside it), one `.jsonl` file per start, where `<project>` is the folder you launched `claude` from with its slashes and dots turned into dashes. The refusal messages above are in the `Server stderr:` entries. `claude --debug` also prints them.

### The `allowed folders:` line

On a healthy start, stderr shows `local-llm: allowed folders: <comma-separated resolved paths>`. This is the exact set the model can read, after symlinks are resolved. A folder that does not exist is skipped with `local-llm: allowed folder not found, skipping: <path>`, and the server starts as long as one folder remains. If a folder you expected is missing from the line, that is why: check the path for a typo.

### First launch is slow or times out

On a cold `npx` cache the first start downloads `@houtini/lm`, which needs network and can take a few seconds. If Claude Code reports the server timed out, run `/mcp` and reconnect. Later starts use the cache.

Behind a proxy that first download fails, because the launcher clears the proxy variables (a proxy would otherwise also carry the local model's traffic, file text included). Pre-warm the cache once from a shell that still has the proxy set, outside any project with a `node_modules`: `npx -y @houtini/lm@3.3.4 </dev/null` (it starts, sees no input and exits). Later starts use the cache.

### `outside the allowed roots` (or `READ FAILED`)

The file is not under any folder in `allowed_dirs`. Add its folder in the plugin options, or the symlink you used points elsewhere. If the folder is already listed, check the server log for `allowed folder not found, skipping` (a typo in the path). Claude will read the file itself in the meantime and tell you why.

### `exceed_context_size_error` (or `context_length_exceeded`)

The file does not fit the model's context. Each engine names this error its own way; [docs/models.md](docs/models.md) lists the form each tested model's engine sends. Check `~/.lmstudio/bin/lms ps` and the size hint's cap. Claude should split inputs above that cap or read slices. The cap estimates chars from tokens, so digit-dense text or large instructions can still overflow; Claude reads the file itself on that error. If the hint assumes a 32k context, check its metadata failure reason and that the endpoint exposes `/api/v0/models`. Select a loaded model with the plugin's `model` option. A pin that is absent or unloaded is reported as `pinned model not loaded`.

### `Error: fetch failed`, `No models loaded`, or `Invalid model identifier`

LM Studio is not serving, or no model is loaded. `Invalid model identifier ... just-in-time (JIT) model loading is disabled` means the `model` option names a model that is not loaded while JIT is off (for example a pin from an earlier setup, such as `qwen3.6-35b-a3b-splash`): clear the option or change it to the model you loaded, then restart Claude Code (section 2). Load the pinned model instead only if it is the one you mean to run. (If the `code_task_files` tool is missing from Claude's tool list instead, the plugin's server failed to start, which is not an LM Studio problem: see [the server does not connect](#the-server-does-not-connect-or-mcp-shows-it-failed) and its refusal table and log.) Run `~/.lmstudio/bin/lms server status` and `~/.lmstudio/bin/lms ps`, then start the server and load the model (steps 2 and 3). When this happens Claude does the job itself by reading the whole file with its Read tool, and the final reply of that turn tells you the cause and how to retry. Later turns in the same session answer without mentioning it and do not call the local model again, so after you fix LM Studio, tell Claude to "try the local model again". Treat this as best-effort behavior from the skill's instructions, not a guarantee.

### Claude never delegates

This is the default: `delegate_tasks` is empty because real-file delegation across mixed tasks produced no more usable answers than a direct read and cost more, on Qwen3.6 Splash and on the tested model ([docs/models.md](docs/models.md)). Ask explicitly ("use the local model to classify …") to test your setup, or save `{"delegate_tasks":"extract"}` to opt in: extraction alone can cost less than a direct read, with slightly lower per-session reliability (numbers per model in [docs/models.md](docs/models.md)). Unprompted delegation then applies only to the kinds named by the size hint, from about 30k characters through the loaded context cap. Inputs above the cap should be split or read directly; many-file and mining jobs use `batch/run.mjs` only on an explicit local-model or batch/local request.

## Swapping the server

The model server is a swap seam. The skill keeps every houtini-specific name (tool name, footer fields, error strings, the `allowed-tools` line) in one table in `skills/delegate-local/SKILL.md`. To use a different MCP server, change that table and the `allowed-tools` line, the `command` in `.mcp.json`, and the launcher's environment. The launcher's fence checks exist because houtini fails open without its roots variable; a replacement needs an equivalent fence. Pointing at a different model in LM Studio needs no code change: load it and set the `model` option, then follow [Trying a new model](docs/models.md#trying-a-new-model) to check it.

## Development

`AGENTS.md` is the contributor guide: layout, design decisions, and why each safety check exists. Run the suite before committing:

```bash
bash tests/test-fence.sh
```

It needs `node`, `jq`, and `curl`. Cases that need a model skip themselves when LM Studio is unreachable. `tests/test-delegation.sh` runs real `claude -p` sessions and costs quota, so it is not part of the per-commit suite.

## License

See `LICENSE`.
