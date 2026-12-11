import { readdirSync, readFileSync } from 'node:fs'

// CPU and memory of the workerd runtime, read from /proc (Linux only; elsewhere null).

const CLOCK_TICKS = 100

function stat(pid: number): { ppid: number; comm: string; cpu: number } | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // comm is in parentheses and may contain spaces; the fields after it are space separated.
    const close = raw.lastIndexOf(')')
    const comm = raw.slice(raw.indexOf('(') + 1, close)
    const fields = raw.slice(close + 2).split(' ')
    return {
      ppid: Number(fields[1]),
      comm,
      cpu: (Number(fields[11]) + Number(fields[12])) / CLOCK_TICKS,
    }
  } catch {
    return null // The process ended between listing and reading.
  }
}

/** The workerd process started (at any depth) by the given wrangler process. */
export function findWorkerd(rootPid: number | undefined): number | null {
  if (process.platform !== 'linux' || rootPid === undefined) return null
  const parents = new Map<number, number>()
  const names = new Map<number, string>()
  for (const entry of readdirSync('/proc')) {
    const pid = Number(entry)
    if (!Number.isInteger(pid)) continue
    const s = stat(pid)
    if (!s) continue
    parents.set(pid, s.ppid)
    names.set(pid, s.comm)
  }
  for (const [pid, name] of names) {
    if (name !== 'workerd') continue
    for (let p: number | undefined = pid; p !== undefined && p > 1; p = parents.get(p)) {
      if (p === rootPid) return pid
    }
  }
  return null
}

export function cpuSeconds(pid: number): number | null {
  return stat(pid)?.cpu ?? null
}

export function rssMb(pid: number): number | null {
  try {
    const line = readFileSync(`/proc/${pid}/status`, 'utf8')
      .split('\n')
      .find((l) => l.startsWith('VmRSS:'))
    return line ? Math.round(Number(line.split(/\s+/)[1]) / 1024) : null
  } catch {
    return null
  }
}
