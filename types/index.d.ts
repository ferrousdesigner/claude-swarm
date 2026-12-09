/** One fact in the shared brain. Short on purpose: it is injected into every worker's prompt. */
export type Fact = {
  /** Normalized key: lowercase, dashes, up to 48 chars. One fact per key. */
  k: string
  /** The finding itself, up to 240 chars. */
  v: string
  /** Confidence 1 (guess) to 3 (verified). */
  c: 1 | 2 | 3
  /** Who wrote it: a worker's short id or `main`. */
  by: string
  /** When, ms since epoch. */
  t: number
}

export type WorkerStatus = 'queued' | 'running' | 'done' | 'failed'

export type Worker = {
  id: string
  agentId?: string
  task: string
  status: WorkerStatus
  summary?: string
  inTokens: number
  outTokens: number
  cachedTokens: number
  ms: number
}

export type Capacity = {
  cpus: number
  load1: number
  freeMb: number
  limit: number
  n: number
  reason: string
}

export type Run = {
  id: string
  task: string
  capacity: Capacity
  workers: Worker[]
  startedAt: number
  endedAt?: number
  plannerTokens: number
}

declare module 'claude-code' {
  interface PluginState {
    swarm: {
      brain: Shaped<Fact[]>
      run: Shaped<Run | null>
      history: Shaped<Run[]>
    }
  }
}
