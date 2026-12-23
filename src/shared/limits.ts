// Session size limits: the app's settings, or a project's own handoff limit.

import type { Project, Settings } from './types.ts'

export interface Limits {
  /** At the end of a turn past this size, the session hands off. */
  handoff: number
  /** Past this size mid-turn, tool calls stop so the turn ends. */
  hardStop: number
}

/**
 * The limits a project's sessions run with. A project sets only its handoff limit; its hard stop
 * keeps the same distance above that as in Settings.
 */
export function limitsFor(
  project: Pick<Project, 'handoffTokens'> | undefined,
  settings: Pick<Settings, 'handoffTokens' | 'hardStopTokens'>,
): Limits {
  const handoff = project?.handoffTokens ?? settings.handoffTokens
  return { handoff, hardStop: handoff + Math.max(0, settings.hardStopTokens - settings.handoffTokens) }
}

/** A stored or sent handoff limit, or undefined (the app's setting) when it isn't a positive number. */
export const cleanHandoffTokens = (x: unknown): number | undefined =>
  typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.round(x) : undefined
