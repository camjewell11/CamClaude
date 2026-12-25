import { useEffect, useState } from 'react'

import type { PcStatus } from '@shared/types'
import { cam } from '../util'

/** The PCs this phone can choose; empty in the desktop window. */
export function usePcs(): PcStatus[] {
  const [pcs, setPcs] = useState<PcStatus[]>([])
  useEffect(() => cam().onPcs?.(setPcs), [])
  return pcs
}

/** Chooses which PC's sessions to show. Hidden while there is only one PC. */
export function PcSwitch({ pcs }: { pcs: PcStatus[] }) {
  if (pcs.length < 2) return null
  const current = cam().currentPc?.() ?? ''
  return (
    <div className="pc-switch" role="group" aria-label="PC">
      {pcs.map(p => (
        <button
          key={p.id}
          className={`${p.id === current ? 'on' : ''} ${p.online ? '' : 'offline'}`}
          aria-pressed={p.id === current}
          onClick={() => cam().selectPc?.(p.id)}
        >
          <span className="pc-name">{p.name}</span>
          {!p.online && <span className="pc-off">off</span>}
          {p.waiting > 0 && (
            <span className="pc-count" aria-label={`${p.waiting} need you`}>
              {p.waiting}
            </span>
          )}
        </button>
      ))}
    </div>
  )
}
