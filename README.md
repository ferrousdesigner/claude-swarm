# swarm

Run one task as many parallel Claude Code worker agents, sized to the machine you are on, sharing a single compact brain of findings, with the fewest tokens.

## What it does

- `/swarm <task>` measures the machine (CPU count, 1-minute load, free memory, the session's agent limit), plans the task into independent subtasks with one cheap structured model call, and runs them as a pool of up to N background workers.
- N is dynamic: `min(idle cores × 1.5, free MB ÷ 350, CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, your cap)`. A machine under load gets fewer workers. The result arrives as one merged report, handed to the main model as a single prompt.
- Workers share a brain: short facts (`key`, one-line value, confidence 1–3). Each worker is handed a digest of the brain when it starts, so later workers already know what earlier ones found. Facts are deduped by key, higher confidence wins, the brain is pruned to a cap, kept with the conversation, and mirrored per folder so the next session starts with what this one learned.
- Token-lean by design: workers run on haiku by default with a 150-word system prompt and no CLAUDE.md, low effort, capped turns, limited tools, and a 120-word final answer. The main model never reads raw worker reports; it reads one merged report. The brain digest and the report are size-capped.
- The main model can call the swarm itself through the `mcp__swarm__run` tool, and read or write the brain through `mcp__swarm__brain_read` and `mcp__swarm__brain_write`.
- A live pane shows slots, workers, token counts and the brain.

## Measured

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark-dark.svg">
  <img alt="Benchmark: one haiku agent took 15.9 s; a swarm of 4 haiku workers took 9.0 s (27 s if run serially). The swarm spent 84.7k tokens, 95% of them cache reads, with 4.4k output. Re-running one area with the brain's facts cut output tokens from about 1.1k to 728." src="assets/benchmark-light.svg" width="960">
</picture>

One task, run two ways on the same Mac (10 CPU, ~7.5 GB free, load ~2), same model (haiku), same instructions: survey a 77-file Next.js repo in four independent areas (routes, components, lib, an MCP package), listing files, main exports and TODOs.

| Run | Wall time | Tokens | Tool calls | Accuracy |
| --- | --- | --- | --- | --- |
| One agent, four parts in sequence | 15.9 s | 48.1k total | 5 | miscounted MCP tools (said 41; real 36) |
| Swarm, 4 workers in parallel | **9.0 s** | 26 uncached in · 4.4k out · 80.3k cache-read | 4 workers, ~3 each | correct (36) |
| Same 4 workers if run one after another | 27 s | same | | |

What that means:

- **1.8× faster wall clock** than the single agent, **3× faster** than its own workers run serially. The speedup grows with the number of independent parts, up to the slot count the machine allows (11 here).
- **Tokens shift, not explode.** Each worker pays the prompt prefix once, so total tokens are higher, but 95% of them are cache reads, which cost a fraction of fresh input. Fresh input was 26 tokens for the whole swarm. Output, the expensive side, was 4.4k.
- **Smaller scopes, fewer mistakes.** Each worker holds one area in context instead of four, and the four workers all verified their counts with grep.
- **The brain pays back on the second pass.** Re-running one of the four parts after the swarm had stored its facts took **5 s, 728 output tokens and zero new discoveries**: the worker confirmed the stored fact and stopped. The first pass averaged ~1.1k output tokens per worker for the same area. Across sessions in one folder, this compounds.

Caveats: one repo, one run each, timings include API latency and vary with machine load. The harness reports a single total for the solo agent, so its in/out/cache split is not shown. Reproduce with `/swarm` on your own repo; the report prints wall vs serial time and the token split every run.

## Commands

| Command | Does |
| --- | --- |
| `/swarm <task>` | Plan, fan out, merge, hand the report to Claude |
| `/swarm status` | The current or last run |
| `/swarm brain` | The shared facts |
| `/swarm forget` | Clear the brain for this folder |
| `/swarm pane` | Open the live pane |

## Options (`/config`)

- **Worker model**: `haiku` (default), `sonnet`, `opus`, `inherit`
- **Max agents**: hard ceiling; `0` sizes from the machine alone
- **Workers may edit files**: off by default, workers only read, search and run commands
- **Brain size**: most facts kept, default 120
- **Open the pane on a run**: on by default

## Install

At the prompt of a terminal session:

```
/plugin install swarm --marketplace ferrousdesigner/claude-swarm
```

Answer `y` to add the marketplace, then pick a scope. From a shell: `claude plugin install swarm --marketplace ferrousdesigner/claude-swarm`. In the desktop app: click + next to the prompt box, Plugins, Add marketplace with `ferrousdesigner/claude-swarm`, then Add plugin.

To run it from a folder while developing: `claude --plugin-dir /path/to/claude-swarm`.

## Notes

- Workers run in the background and cannot ask you permission questions, so they inherit the session's permission mode. In a mode that prompts, a worker's blocked tool call ends that worker with `BLOCKED`.
- A reload of the mod during a run (editing its files) orphans the running workers' reports; they then reach the main conversation unmerged.
