import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'

interface Toast {
  id: number
  text: string
  tone: 'info' | 'success' | 'warning'
}

const Ctx = createContext<(text: string, tone?: Toast['tone']) => void>(() => {})

export function useToast() {
  return useContext(Ctx)
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([])
  const push = useCallback((text: string, tone: Toast['tone'] = 'info') => {
    const id = Date.now() + Math.random()
    setItems((xs) => [...xs.filter((x) => x.text !== text).slice(-2), { id, text, tone }])
    setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), 3200)
  }, [])
  const value = useMemo(() => push, [push])
  return (
    <Ctx.Provider value={value}>
      {children}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex flex-col items-center gap-2 px-4"
        role="status"
        aria-live="polite"
      >
        {items.map((t) => (
          <div
            key={t.id}
            className="animate-fade-in pointer-events-auto flex items-center gap-2 rounded-full border border-line bg-surface-2/95 px-4 py-2 text-sm shadow-float backdrop-blur"
          >
            <span
              aria-hidden
              className={`size-2 rounded-full ${
                t.tone === 'success'
                  ? 'bg-success'
                  : t.tone === 'warning'
                    ? 'bg-warning'
                    : 'bg-info'
              }`}
            />
            {t.text}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  )
}
