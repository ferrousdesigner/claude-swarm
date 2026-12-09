import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Capacity, Fact, Run, Worker } from '../types'

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

const PANE = 'swarm'
const WORKER_TYPE = 'swarm:worker'
const TOOL_READ = 'mcp__swarm__brain_read'
const TOOL_WRITE = 'mcp__swarm__brain_write'
const TOOL_RUN = 'mcp__swarm__run'

// Bump a shape when its value's fields change: a reload then declines what the
// earlier code stored.
const brain = atom({ plugin: 'swarm', key: 'brain' } as const, [], { shape: 'brain-1' })
const run = atom({ plugin: 'swarm', key: 'run' } as const, null, { shape: 'run-1' })
const history = atom({ plugin: 'swarm', key: 'history' } as const, [], { shape: 'history-1' })

// ---------------------------------------------------------------------------
// Limits that keep the token bill down
// ---------------------------------------------------------------------------

const FACT_KEY_CHARS = 48
const FACT_VALUE_CHARS = 240
const DIGEST_CHARS = 2400 // what a worker is handed of the brain
const SUMMARY_CHARS = 600 // what is kept of a worker's final message
const REPORT_FACT_CHARS = 1400
const HISTORY_KEEP = 10
const WORKER_MAX_TURNS = 30

// ---------------------------------------------------------------------------
// Prompts (short on purpose: each is paid once per worker)
// ---------------------------------------------------------------------------

const WORKER_PROMPT = `You are one worker in a swarm. Sibling workers run in parallel on other subtasks. You all share one BRAIN of facts.

Rules:
1. Do only your subtask. Do not explore beyond it.
2. The BRAIN digest in your task is what the swarm already knows. Trust c3 facts, check c1 facts before relying on them. Call ${TOOL_READ} with a query only for a specific fact missing from the digest.
3. As you go, store every reusable finding with ${TOOL_WRITE}: paths, symbols, decisions, correlations, dead ends. Short keys, one line each, confidence 1-3, at most 8 facts per call. Never store secrets.
4. Be terse. Prefer Grep and Glob to reading whole files. Read only the lines you need. No preamble, never restate the task.
5. Final message under 120 words: start with DONE or BLOCKED, give file:line refs, and point to brain keys instead of repeating facts ("see brain: auth-flow, db-schema").`

const PLAN_PROMPT = `Split the task into independent subtasks that can run in parallel with no ordering between them. Each subtask is one self-contained line that names its scope (paths, modules, questions). Use fewer subtasks when the task does not split well; one is fine. Return JSON only: {"subtasks": ["...", "..."]}`

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const clip = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`
}

const normKey = (key: string): string =>
  key
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, FACT_KEY_CHARS)

const confidence = (c: unknown): 1 | 2 | 3 => {
  const n = Math.round(Number(c))
  return n >= 3 ? 3 : n <= 1 ? 1 : 2
}

const shortId = (): string => Math.random().toString(36).slice(2, 8)

/** Highest confidence first, then newest: what survives a prune and what a digest leads with. */
const ranked = (facts: Fact[]): Fact[] => [...facts].sort((a, b) => b.c - a.c || b.t - a.t)

const prune = (facts: Fact[], max: number): Fact[] => ranked(facts).slice(0, Math.max(1, max))

const digest = (facts: Fact[], budget: number, query?: string): string => {
  const q = query?.toLowerCase().trim()
  const picked = ranked(facts).filter(
    f => !q || f.k.includes(q) || f.v.toLowerCase().includes(q),
  )
  const lines: string[] = []
  let used = 0
  for (const f of picked) {
    const line = `- ${f.k} (c${f.c}): ${f.v}`
    if (used + line.length + 1 > budget) break
    lines.push(line)
    used += line.length + 1
  }
  if (lines.length === 0) return q ? `(no fact matches "${q}")` : '(brain is empty)'
  const left = picked.length - lines.length
  return left > 0 ? `${lines.join('\n')}\n- …${left} more (query ${TOOL_READ})` : lines.join('\n')
}

const seconds = (ms: number): string => `${Math.round(ms / 1000)}s`

const tokens = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

const parseJson = (text: string): unknown => {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// The module
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// What the hoisted functions share: the options and the session's live maps.
// Functions that take `$` are declared at the top level, as the engine asks.
// ---------------------------------------------------------------------------

type Usage = { input: number; output: number; cached: number }
type Answer = { text: string; usage?: Usage }

type Ctx = {
  workerModel: string
  maxAgents: number
  allowEdits: boolean
  maxFacts: number
  autoPane: boolean
  cwd: string
  /** agentId → takes the worker's answer */
  pending: Map<string, (text: string, usage?: Usage) => void>
  /** worker id → takes the answer once it is paired with its agent */
  pendingByWorker: Map<string, (a: Answer) => void>
  settled: Set<string>
}

const storeKey = (ctx: Ctx) => `brain:${ctx.cwd}`

// ---------------------------------------------------------------------------
// Brain
// ---------------------------------------------------------------------------

const remember = async (
  $: EngineInterface,
  ctx: Ctx,
  incoming: readonly { k?: unknown; v?: unknown; c?: unknown }[],
  by: string,
): Promise<{ stored: number; total: number }> => {
  const now = await $.clock.now()
  let stored = 0
  const list = await update(
    $,
    brain,
    facts => {
      const map = new Map(facts.map(f => [f.k, f] as const))
      for (const raw of incoming.slice(0, 8)) {
        const k = normKey(String(raw.k ?? ''))
        const v = clip(String(raw.v ?? ''), FACT_VALUE_CHARS)
        if (!k || !v) continue
        const c = confidence(raw.c ?? 2)
        const prev = map.get(k)
        if (prev && prev.c > c && prev.v !== v) continue // a stronger fact stands
        map.set(k, { k, v, c, by, t: now })
        stored += 1
      }
      return prune([...map.values()], ctx.maxFacts)
    },
    { lasts: 'transcript' },
  )
  void $.store.set(storeKey(ctx), list).catch(() => undefined)
  return { stored, total: list.length }
}

// ---------------------------------------------------------------------------
// Capacity: how many workers this machine takes right now
// ---------------------------------------------------------------------------

const measure = async ($: EngineInterface, ctx: Ctx): Promise<Capacity> => {
  const limits = await $.agent.limits()
  let cpus = 4
  let load1 = 0
  let freeMb = 2048
  let read = false

  // macOS
  try {
    const r = await $.process.run(['sysctl', '-n', 'hw.ncpu', 'vm.loadavg'], { timeoutMs: 4000 })
    if (r.exitCode === 0) {
      const [ncpu = '', load = ''] = r.stdout.trim().split('\n')
      cpus = Math.max(1, parseInt(ncpu, 10) || cpus)
      load1 = parseFloat(load.replace(/[{}]/g, '').trim().split(/\s+/)[0] ?? '0') || 0
      read = true
    }
    const vm = await $.process.run(['vm_stat'], { timeoutMs: 4000 })
    if (vm.exitCode === 0) {
      const page = parseInt(/page size of (\d+)/.exec(vm.stdout)?.[1] ?? '16384', 10)
      const pages = (name: string) =>
        parseInt(new RegExp(`${name}:\\s+(\\d+)`).exec(vm.stdout)?.[1] ?? '0', 10)
      const free = pages('Pages free') + pages('Pages inactive') + pages('Pages speculative')
      if (free > 0) freeMb = Math.round((free * page) / 1048576)
    }
  } catch {
    // not macOS
  }

  // Linux
  if (!read) {
    try {
      const n = await $.process.run(['nproc'], { timeoutMs: 4000 })
      if (n.exitCode === 0) cpus = Math.max(1, parseInt(n.stdout.trim(), 10) || cpus)
      const la = await $.fs.read('/proc/loadavg')
      load1 = parseFloat(la.split(/\s+/)[0] ?? '0') || 0
      const mem = await $.fs.read('/proc/meminfo')
      const kb = parseInt(/MemAvailable:\s+(\d+)/.exec(mem)?.[1] ?? '0', 10)
      if (kb > 0) freeMb = Math.round(kb / 1024)
      read = true
    } catch {
      // unknown platform: defaults stand
    }
  }

  // Workers wait on the API far more than on the CPU, so idle cores are
  // oversubscribed a little; memory is the harder wall (each worker is a
  // model loop with its tool processes).
  const idleCores = Math.max(0.5, cpus - load1)
  const byCpu = Math.max(1, Math.round(idleCores * 1.5))
  const byMem = Math.max(1, Math.floor(freeMb / 350))
  let n = Math.min(byCpu, byMem, limits.concurrent)
  if (ctx.maxAgents > 0) n = Math.min(n, ctx.maxAgents)
  n = Math.max(1, n)
  const reason = `${cpus} cpu, load ${load1.toFixed(1)}, ${freeMb} MB free → cpu ${byCpu}, mem ${byMem}, limit ${limits.concurrent}${ctx.maxAgents ? `, cap ${ctx.maxAgents}` : ''}`
  return { cpus, load1, freeMb, limit: limits.concurrent, n, reason }
}

// ---------------------------------------------------------------------------
// Planning: one cheap structured call, no tool loop
// ---------------------------------------------------------------------------

const plan = async (
  $: EngineInterface,
  ctx: Ctx,
  task: string,
  most: number,
): Promise<{ subtasks: string[]; tokens: number }> => {
  const facts = await read($, brain)
  const known = facts.length ? `\n\nKnown already (do not re-investigate):\n${digest(facts, 1200)}` : ''
  try {
    const r = await $.model.complete({
      model: ctx.workerModel === 'inherit' ? 'haiku' : ctx.workerModel,
      system: `${PLAN_PROMPT}\nAt most ${most} subtasks.`,
      prompt: `TASK:\n${task}${known}`,
      maxTokens: 700,
      effort: 'low',
      timeoutMs: 45000,
      schema: {
        type: 'object',
        properties: { subtasks: { type: 'array', items: { type: 'string' } } },
        required: ['subtasks'],
        additionalProperties: false,
      },
    })
    if (!r.isAnswered) return { subtasks: [task], tokens: 0 }
    const parsed = parseJson(r.text) as { subtasks?: unknown } | undefined
    const list = Array.isArray(parsed?.subtasks)
      ? parsed.subtasks.map(s => clip(String(s), 400)).filter(Boolean).slice(0, most)
      : []
    const used = r.usage.input_tokens + r.usage.output_tokens
    return { subtasks: list.length ? list : [task], tokens: used }
  } catch {
    return { subtasks: [task], tokens: 0 }
  }
}

// ---------------------------------------------------------------------------
// The run: a pool of at most N workers over K subtasks
// ---------------------------------------------------------------------------

const setRun = ($: EngineInterface, change: (r: Run) => Run) =>
  update($, run, r => (r ? change(r) : r))

const spawnWorker = async ($: EngineInterface, ctx: Ctx, current: Run, w: Worker, k: number): Promise<void> => {
  const facts = await read($, brain)
  const index = current.workers.findIndex(x => x.id === w.id) + 1
  const prompt = `SUBTASK ${index}/${k}: ${w.task}\n\nSWARM GOAL: ${clip(current.task, 600)}\n\nBRAIN (${facts.length} facts):\n${digest(facts, DIGEST_CHARS)}`

  const answered = new Promise<Answer>(resolve => {
    ctx.pendingByWorker.set(w.id, resolve)
  })

  const started = await $.agent.spawn({
    subagentType: WORKER_TYPE,
    prompt,
    description: `swarm ${index}/${k}: ${clip(w.task, 40)}`,
  })

  if (started.deny !== undefined) {
    ctx.pendingByWorker.delete(w.id)
    await setRun($, r => ({
      ...r,
      workers: r.workers.map(x => (x.id === w.id ? { ...x, status: 'failed', summary: `not started: ${started.deny}` } : x)),
    }))
    return
  }

  const agentId = started.agentId ?? ''
  const t0 = await $.clock.now()
  ctx.pending.set(agentId, (text, usage) => {
    const resolve = ctx.pendingByWorker.get(w.id)
    ctx.pendingByWorker.delete(w.id)
    resolve?.({ text, usage })
  })
  await setRun($, r => ({
    ...r,
    workers: r.workers.map(x => (x.id === w.id ? { ...x, agentId, status: 'running' } : x)),
  }))

  const { text, usage } = await answered
  const t1 = await $.clock.now()
  const failed = /^\s*BLOCKED/i.test(text) || text.trim() === ''
  await setRun($, r => ({
    ...r,
    workers: r.workers.map(x =>
      x.id === w.id
        ? {
            ...x,
            status: failed ? 'failed' : 'done',
            summary: clip(text || '(no answer)', SUMMARY_CHARS),
            inTokens: usage?.input ?? 0,
            outTokens: usage?.output ?? 0,
            cachedTokens: usage?.cached ?? 0,
            ms: t1 - t0,
          }
        : x,
    ),
  }))
}


const report = (r: Run, before: number, after: number, facts: Fact[]): string => {
  const done = r.workers.filter(w => w.status === 'done').length
  const failed = r.workers.filter(w => w.status === 'failed').length
  const inT = r.workers.reduce((s, w) => s + w.inTokens, 0)
  const outT = r.workers.reduce((s, w) => s + w.outTokens, 0)
  const cached = r.workers.reduce((s, w) => s + w.cachedTokens, 0)
  const wall = (r.endedAt ?? r.startedAt) - r.startedAt
  const serial = r.workers.reduce((s, w) => s + w.ms, 0)
  const lines = [
    `SWARM REPORT · ${r.workers.length} workers over ${r.capacity.n} slots (${r.capacity.reason}) · ${done} done, ${failed} blocked · wall ${seconds(wall)} vs ${seconds(serial)} serial`,
    `tokens: workers uncached-in ${tokens(inT)} / out ${tokens(outT)} / cache-read ${tokens(cached)}; planner ${tokens(r.plannerTokens)} · brain ${before} → ${after} facts`,
    '',
    ...r.workers.map((w, i) => `[${i + 1}] ${w.status.toUpperCase()} · ${clip(w.task, 110)}\n    ${w.summary ?? '(no summary)'}`),
    '',
    `BRAIN (top facts; query ${TOOL_READ} for the rest):`,
    digest(facts, REPORT_FACT_CHARS),
  ]
  return lines.join('\n')
}

const runSwarm = async ($: EngineInterface, ctx: Ctx, task: string, presplit?: readonly string[]): Promise<string> => {
  const active = await read($, run)
  if (active && active.endedAt === undefined) {
    return `A swarm is already running (${active.workers.length} workers on "${clip(active.task, 60)}"). Wait for it, or /swarm status.`
  }

  if (ctx.autoPane) void $.ui.open({ id: PANE, title: 'Swarm' }).catch(() => undefined)
  $.ui.status('swarm: sizing')
  const capacity = await measure($, ctx)

  $.ui.status(`swarm: planning (≤${capacity.n})`)
  const given = (presplit ?? []).map(s => clip(String(s), 400)).filter(Boolean)
  const planned = given.length ? { subtasks: given, tokens: 0 } : await plan($, ctx, task, Math.max(1, capacity.n * 2))

  const startedAt = await $.clock.now()
  const before = (await read($, brain)).length
  const workers: Worker[] = planned.subtasks.map(sub => ({
    id: shortId(),
    task: sub,
    status: 'queued',
    inTokens: 0,
    outTokens: 0,
    cachedTokens: 0,
    ms: 0,
  }))
  const current: Run = {
    id: shortId(),
    task,
    capacity,
    workers,
    startedAt,
    plannerTokens: planned.tokens,
  }
  await update($, run, () => current)

  // Pool: at most capacity.n in flight; a worker that ends frees a slot.
  const queue = [...workers]
  const k = workers.length
  const lane = async () => {
    for (;;) {
      const next = queue.shift()
      if (!next) return
      $.ui.status(`swarm: ${k - queue.length}/${k} started`)
      try {
        await spawnWorker($, ctx, current, next, k)
      } catch (error) {
        await setRun($, r => ({
          ...r,
          workers: r.workers.map(x =>
            x.id === next.id ? { ...x, status: 'failed', summary: `error: ${clip(String(error), 200)}` } : x,
          ),
        }))
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(capacity.n, k) }, lane))

  const endedAt = await $.clock.now()
  const finished = (await setRun($, r => ({ ...r, endedAt }))) as Run
  await update($, history, list => [finished, ...list].slice(0, HISTORY_KEEP))
  const facts = await read($, brain)
  $.ui.status(undefined)
  $.ui.toast(`Swarm done: ${finished.workers.length} workers in ${seconds(endedAt - startedAt)}`)
  return report(finished, before, facts.length, facts)
}

export const register: Register = (on, options) => {
  const ctx: Ctx = {
    workerModel: String(options.workerModel ?? 'haiku'),
    maxAgents: Math.max(0, Math.floor(Number(options.maxAgents ?? 0)) || 0),
    allowEdits: options.allowEdits === true,
    maxFacts: Math.max(10, Math.floor(Number(options.maxFacts ?? 120)) || 120),
    autoPane: options.autoPane !== false,
    cwd: '',
    pending: new Map(),
    pendingByWorker: new Map(),
    settled: new Set(),
  }
  const { workerModel, allowEdits, maxFacts } = ctx
  const pending = ctx.pending
  const settled = ctx.settled

  // -------------------------------------------------------------------------
  // Hooks
  // -------------------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    ctx.cwd = e.cwd

    // Seed the session's brain from what earlier sessions in this folder learned.
    const have = await read($, brain)
    if (have.length === 0) {
      const kept = (await $.store.get(storeKey(ctx)).catch(() => undefined)) as Fact[] | undefined
      if (Array.isArray(kept) && kept.length) {
        await update($, brain, () => prune(kept, maxFacts), { lasts: 'transcript' })
      }
    }

    const tools = ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'WebSearch', TOOL_READ, TOOL_WRITE]
    if (allowEdits) tools.push('Edit', 'Write', 'MultiEdit', 'NotebookEdit')

    await Promise.all([
      $.agent.register({
        name: 'worker',
        description: 'Internal swarm worker; spawned by the swarm mod, not by the model.',
        prompt: WORKER_PROMPT,
        tools,
        model: workerModel,
        effort: 'low',
        maxTurns: WORKER_MAX_TURNS,
        omitClaudeMd: true,
        background: true,
      }),
      $.tool.register({
        name: 'brain_read',
        title: 'Brain read',
        description: `Read the swarm's shared brain: short facts workers and you have stored. Pass "query" to filter by substring. Cheap: a few hundred tokens.`,
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string', description: 'substring filter over keys and values' } },
          additionalProperties: false,
        },
        isReadOnly: true,
        isConcurrencySafe: true,
        isDeferred: false,
      }),
      $.tool.register({
        name: 'brain_write',
        title: 'Brain write',
        description: `Store up to 8 reusable facts in the swarm's shared brain so parallel workers and later sessions do not rediscover them. Each fact: k (short key), v (one line), c (confidence 1-3). Same key overwrites unless the stored fact is more confident.`,
        inputSchema: {
          type: 'object',
          properties: {
            facts: {
              type: 'array',
              maxItems: 8,
              items: {
                type: 'object',
                properties: {
                  k: { type: 'string', description: 'short key, e.g. auth-flow' },
                  v: { type: 'string', description: 'the fact, one line' },
                  c: { type: 'integer', minimum: 1, maximum: 3, description: '1 guess, 2 likely, 3 verified' },
                },
                required: ['k', 'v'],
                additionalProperties: false,
              },
            },
          },
          required: ['facts'],
          additionalProperties: false,
        },
        isConcurrencySafe: true,
        isDeferred: false,
      }),
      $.tool.register({
        name: 'run',
        title: 'Swarm run',
        description: `Fan a large, splittable task out to parallel worker agents (as many as this machine takes right now) that share one brain, and get back ONE merged report. Use for surveys, audits, multi-area research or many independent checks, not for a single edit. Give the whole task in "task"; add "subtasks" only when you already know the split. Blocks until every worker is done.`,
        inputSchema: {
          type: 'object',
          properties: {
            task: { type: 'string', description: 'the whole task, with the goal and the scope' },
            subtasks: { type: 'array', items: { type: 'string' }, description: 'optional: independent subtasks, one line each' },
          },
          required: ['task'],
          additionalProperties: false,
        },
        isDeferred: false,
        whenToUse: 'A task that splits into independent parts and would take one agent many minutes.',
        searchHint: 'swarm parallel agents fan out shared brain',
      }),
      $.command.register({
        name: 'swarm',
        description: 'Run a task as parallel workers with a shared brain · also: status, brain, forget, pane',
        argumentHint: '<task> | status | brain | forget | pane',
      }),
    ])

    return next(e)
  })

  // The worker type is the mod's to spawn, not the model's to pick.
  on('agent.offer', { agent: WORKER_TYPE }, () => ({ isOffered: false }))

  // A worker's answer: taken here, so the main model never reads N raw reports.
  on('agent.report', { subagentType: WORKER_TYPE }, async ($, e, next) => {
    const resolve = pending.get(e.agentId)
    if (!resolve) return next(e) // not this copy's worker (a reload mid-run): let it through
    if (!settled.has(e.agentId)) {
      settled.add(e.agentId)
      resolve(e.text)
      pending.delete(e.agentId)
    }
    return { consumed: 'swarm merges worker reports into one' }
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId && pending.has(e.agentId) && !settled.has(e.agentId)) {
      settled.add(e.agentId)
      const usage = e.usage
        ? { input: e.usage.input_tokens, output: e.usage.output_tokens, cached: e.usage.cache_read_input_tokens }
        : undefined
      pending.get(e.agentId)?.(e.answer, usage)
      pending.delete(e.agentId)
    } else if (e.agentId && settled.has(e.agentId) && e.usage) {
      // the report came first; fill in the cost
      const usage = { input: e.usage.input_tokens, output: e.usage.output_tokens, cached: e.usage.cache_read_input_tokens }
      await setRun($, r => ({
        ...r,
        workers: r.workers.map(w =>
          w.agentId === e.agentId ? { ...w, inTokens: usage.input, outTokens: usage.output, cachedTokens: usage.cached } : w,
        ),
      }))
    }
    return next(e)
  })

  // ---- tools ---------------------------------------------------------------

  on('tool.run', { tool: TOOL_READ }, async ($, e) => {
    const facts = await read($, brain)
    const query = typeof e.query === 'string' ? e.query : undefined
    return { result: `${facts.length} facts\n${digest(facts, 4000, query)}` }
  })

  on('tool.run', { tool: TOOL_WRITE }, async ($, e) => {
    const facts = Array.isArray(e.facts) ? (e.facts as { k?: unknown; v?: unknown; c?: unknown }[]) : []
    if (facts.length === 0) return { deny: 'brain_write: give facts: [{ k, v, c }]' }
    const by = e.agentId ? `w:${e.agentId.slice(-4)}` : 'main'
    const { stored, total } = await remember($, ctx, facts, by)
    return { result: `stored ${stored}, brain holds ${total}` }
  })

  on('tool.run', { tool: TOOL_RUN }, async ($, e) => {
    const task = typeof e.task === 'string' ? e.task.trim() : ''
    if (!task) return { deny: 'run: "task" is required' }
    const subtasks = Array.isArray(e.subtasks) ? e.subtasks.map(String) : undefined
    const text = await runSwarm($, ctx, task, subtasks)
    return { result: text }
  })

  // ---- /swarm ---------------------------------------------------------------

  on('command.run', { command: 'swarm' }, async ($, e) => {
    const args = e.args.trim()
    const word = args.split(/\s+/)[0]?.toLowerCase() ?? ''

    if (word === '' || word === 'help') {
      const cap = await measure($, ctx)
      return {
        text: [
          `swarm · this machine takes ${cap.n} workers now (${cap.reason})`,
          `/swarm <task>   plan, fan out to ≤${cap.n} workers sharing one brain, hand the merged report to Claude`,
          '/swarm status   the current or last run',
          '/swarm brain    the shared facts',
          '/swarm forget   clear the brain for this folder',
          '/swarm pane     open the live pane',
          `Workers: ${workerModel}, ${allowEdits ? 'may edit files' : 'read-only'}, brain ≤${maxFacts} facts. Change in /config.`,
        ].join('\n'),
        isTextDisplayOnly: true,
      }
    }

    if (word === 'pane') {
      await $.ui.open({ id: PANE, title: 'Swarm', focus: true, closeOnEscape: true })
      return { text: 'Swarm pane opened.', isTextDisplayOnly: true }
    }

    if (word === 'brain') {
      const facts = await read($, brain)
      return { text: `${facts.length} facts\n${digest(facts, 6000)}`, isTextDisplayOnly: true }
    }

    if (word === 'forget') {
      await update($, brain, () => [], { lasts: 'transcript' })
      await $.store.delete(storeKey(ctx)).catch(() => undefined)
      return { text: 'Brain cleared for this folder.', isTextDisplayOnly: true }
    }

    if (word === 'status') {
      const r = (await read($, run)) ?? (await read($, history))[0] ?? null
      if (!r) return { text: 'No swarm has run yet.', isTextDisplayOnly: true }
      const facts = await read($, brain)
      return { text: report(r, 0, facts.length, facts).split('\n\nBRAIN')[0] ?? '', isTextDisplayOnly: true }
    }

    // A task: run in the background and hand the merged report to the main
    // model as one prompt when it is done, so the person is answered.
    const task = args
    // Started from a timer, so the run is its own work and outlives this
    // dispatch; its spawns count from the main conversation, at depth 1.
    $.clock.after(0, () => {
      void runSwarm($, ctx, task)
        .then(text =>
          $.prompt.submit({
            text: `The swarm finished the task "${clip(task, 120)}". Below is its merged report. Use it to answer or continue the task for the user; do not re-run the workers. Query ${TOOL_READ} if a brain fact is needed in full.\n\n${text}`,
          }),
        )
        .catch((error: unknown) => {
          $.ui.toast(`swarm failed: ${clip(String(error), 80)}`)
          $.ui.log(`swarm failed: ${String(error)}`, { to: 'transcript' })
        })
    })
    return { text: `Swarm started on: ${clip(task, 100)} · sizing and planning… the report arrives as a prompt when every worker is done. /swarm status or /swarm pane to watch.`, isTextDisplayOnly: true }
  })

  // ---- the pane -------------------------------------------------------------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Progress } = $.ui.resolve(e)
    const r = (await read($, run)) ?? (await read($, history))[0] ?? null
    const facts = await read($, brain)
    const rows = e.viewport?.rows ?? 30
    const width = e.props.bodyColumns

    if (!r) {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text bold>Swarm</Text>
          <Text dimColor>No run yet. /swarm &lt;task&gt; to start one.</Text>
          <Text dimColor>Brain: {facts.length} facts</Text>
        </Box>
      )
    }

    const done = r.workers.filter(w => w.status === 'done' || w.status === 'failed').length
    const running = r.workers.filter(w => w.status === 'running').length
    const inT = r.workers.reduce((s, w) => s + w.inTokens, 0)
    const outT = r.workers.reduce((s, w) => s + w.outTokens, 0)
    const isLive = r.endedAt === undefined
    const mark = (w: Worker) =>
      w.status === 'done' ? '✓' : w.status === 'failed' ? '✗' : w.status === 'running' ? '●' : '○'
    const color = (w: Worker) =>
      w.status === 'done' ? 'green' : w.status === 'failed' ? 'red' : w.status === 'running' ? 'yellow' : undefined

    const room = Math.max(1, rows - 9)
    const shown = r.workers.slice(0, room)
    const factRoom = Math.max(0, rows - 9 - shown.length - 2)

    return (
      <Box flexDirection="column" paddingX={1}>
        <Text bold>Swarm {isLive ? '· running' : '· done'}</Text>
        <Text dimColor>{clip(r.task, Math.max(10, width - 2))}</Text>
        <Progress
          label={`${done}/${r.workers.length} workers · ${running} live · ${r.capacity.n} slots`}
          value={done}
          max={r.workers.length}
          valueText={`${done} of ${r.workers.length}`}
        />
        <Text dimColor>{clip(r.capacity.reason, Math.max(10, width - 2))}</Text>
        <Text dimColor>
          tokens in {tokens(inT)} · out {tokens(outT)} · planner {tokens(r.plannerTokens)} · brain {facts.length}
        </Text>
        <Box flexDirection="column" marginTop={1}>
          {shown.map((w, i) => (
            <Text color={color(w)}>
              {mark(w)} {i + 1}. {clip(w.summary ?? w.task, Math.max(10, width - 6))}
            </Text>
          ))}
          {r.workers.length > shown.length && <Text dimColor>…{r.workers.length - shown.length} more</Text>}
        </Box>
        {factRoom > 0 && facts.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            <Text bold>Brain</Text>
            {ranked(facts)
              .slice(0, factRoom)
              .map(f => (
                <Text dimColor>
                  {clip(`${f.k}: ${f.v}`, Math.max(10, width - 2))}
                </Text>
              ))}
          </Box>
        )}
      </Box>
    )
  })
}
