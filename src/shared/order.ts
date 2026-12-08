// Reordering a list of ids, for the sidebar's project order.

/** `ids` with `id` moved to `to`, an index in the list without it (clamped to the ends). */
export function movedIds(ids: readonly string[], id: string, to: number): string[] {
  const rest = ids.filter(x => x !== id)
  const at = Math.max(0, Math.min(rest.length, to))
  return [...rest.slice(0, at), id, ...rest.slice(at)]
}
