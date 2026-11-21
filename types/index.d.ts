export type Limit = { kind: string; percent: number | null; resetsAt: string | null }

export type Snapshot = {
  at: number
  compacts?: number
  contextPercent: number | null
  contextTokens: number | null
  contextWindow: number
  limits: Limit[]
}

declare module 'claude-code' {
  interface PluginState {
    'ctx-meters': { snap: Snapshot | null }
  }
}
