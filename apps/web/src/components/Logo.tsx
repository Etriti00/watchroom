import { Link } from 'react-router'
import { m } from '../lib/messages'

export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <Link
      to="/"
      className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2.5 rounded-lg font-semibold tracking-tight"
    >
      <span className="grid size-8 place-items-center rounded-[9px] brand-gradient" aria-hidden>
        <svg viewBox="0 0 32 32" className="size-5">
          <path d="M12 9.5v13l11-6.5z" fill="#0b0b10" />
        </svg>
      </span>
      {!compact && <span className="text-lg">{m.brand}</span>}
      {compact && <span className="sr-only">{m.brand}</span>}
    </Link>
  )
}
