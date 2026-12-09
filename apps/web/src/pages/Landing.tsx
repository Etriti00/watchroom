import { useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import { Clapperboard, Loader2, MessageCircle, Play, Timer, Video } from 'lucide-react'
import { ApiError, createRoom, inviteUrl } from '../lib/api'
import { m } from '../lib/messages'
import { claims, prefs } from '../lib/storage'
import { useToast } from '../lib/toast'
import { Logo } from '../components/Logo'

export function Landing() {
  const navigate = useNavigate()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [needCode, setNeedCode] = useState(false)
  const [code, setCode] = useState(prefs.code())
  const [codeError, setCodeError] = useState<string | null>(null)

  async function start(e?: FormEvent) {
    e?.preventDefault()
    if (busy) return
    setBusy(true)
    setCodeError(null)
    try {
      const room = await createRoom(code || undefined)
      if (code) prefs.setCode(code)
      claims.set(room.roomId, room.claimToken)
      try {
        await navigator.clipboard.writeText(inviteUrl(room.roomId))
        toast(m.linkCopied, 'success')
      } catch {
        // Clipboard can be unavailable; the room shows a copy button.
      }
      void navigate(`/r/${room.roomId}`)
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setNeedCode(true)
        if (code) setCodeError(m.partyCodeWrong)
      } else {
        toast('Could not start a party. Check your connection and try again.', 'warning')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="relative min-h-full overflow-hidden">
      <div
        aria-hidden
        className="pointer-events-none absolute -top-40 left-1/2 h-[36rem] w-[60rem] -translate-x-1/2 rounded-full opacity-30 blur-3xl brand-gradient"
      />
      <header className="relative mx-auto flex max-w-6xl items-center justify-between px-6 py-6">
        <Logo />
      </header>
      <main className="relative mx-auto grid max-w-6xl gap-16 px-6 pb-20 pt-10 lg:grid-cols-[1.1fr_1fr] lg:items-center lg:pt-20">
        <section>
          <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-6xl">
            Watch anything <span className="text-gradient">together</span>, perfectly in sync.
          </h1>
          <p className="mt-6 max-w-xl text-lg text-fg-muted text-pretty">{m.subTagline}</p>
          <form onSubmit={start} className="mt-10 flex flex-col gap-4 sm:max-w-md">
            {needCode && (
              <div className="animate-fade-in">
                <label htmlFor="code" className="mb-1.5 block text-sm font-medium">
                  {m.partyCode}
                </label>
                <input
                  id="code"
                  autoFocus
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoComplete="off"
                  aria-describedby="code-help"
                  aria-invalid={codeError !== null}
                  className="h-12 w-full rounded-control border border-line bg-surface px-4 outline-none focus:border-accent"
                />
                <p
                  id="code-help"
                  className={`mt-1.5 text-sm ${codeError ? 'text-danger' : 'text-fg-subtle'}`}
                >
                  {codeError ?? m.partyCodeHelp}
                </p>
              </div>
            )}
            <button
              type="submit"
              disabled={busy}
              className="group inline-flex h-14 items-center justify-center gap-2.5 rounded-full px-8 text-lg font-semibold text-accent-fg brand-gradient shadow-glow transition hover:brightness-110 active:scale-[0.98] disabled:opacity-70"
            >
              {busy ? (
                <Loader2 className="size-5 animate-spin" aria-hidden />
              ) : (
                <Play className="size-5 fill-current" aria-hidden />
              )}
              {busy ? m.starting : m.startParty}
            </button>
            <p className="text-sm text-fg-subtle">No sign up. The invite link is copied for you.</p>
          </form>
        </section>
        <section aria-label="Highlights" className="grid gap-4 sm:grid-cols-2">
          {[
            {
              icon: Timer,
              title: 'Millisecond sync',
              body: 'A shared clock and gentle speed nudges keep every screen on the same frame.',
            },
            {
              icon: Clapperboard,
              title: 'Bring any source',
              body: 'Netflix, YouTube, Disney+, video links, or any browser tab.',
            },
            {
              icon: Video,
              title: 'Faces and voices',
              body: 'Camera tiles and voice chat right beside the movie.',
            },
            {
              icon: MessageCircle,
              title: 'Chat and reactions',
              body: 'Throw a 🔥 on screen when the twist lands.',
            },
          ].map(({ icon: Icon, title, body }) => (
            <article
              key={title}
              className="rounded-card border border-line bg-surface/70 p-5 backdrop-blur"
            >
              <Icon className="size-5 text-accent" aria-hidden />
              <h2 className="mt-3 font-semibold">{title}</h2>
              <p className="mt-1 text-sm text-fg-muted">{body}</p>
            </article>
          ))}
        </section>
      </main>
    </div>
  )
}
