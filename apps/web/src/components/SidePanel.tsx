import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Crown, Mic, MicOff, Send, UserMinus } from 'lucide-react'
import { LIMITS, type ChatMessage, type Member } from '@watchroom/protocol'
import type { RoomClient } from '@watchroom/client'
import { m } from '../lib/messages'

interface Props {
  client: RoomClient
  me: string | null
  host: string | null
  members: Member[]
  chat: ChatMessage[]
}

export function SidePanel(p: Props) {
  const [tab, setTab] = useState<'chat' | 'people'>('chat')
  return (
    <aside
      className="flex h-full min-h-0 flex-col border-l border-line bg-surface"
      aria-label="Party"
    >
      <div role="tablist" aria-label="Party panel" className="flex gap-1 border-b border-line p-2">
        {(['chat', 'people'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            id={`tab-${t}`}
            aria-selected={tab === t}
            aria-controls={`panel-${t}`}
            onClick={() => setTab(t)}
            className={`h-11 flex-1 rounded-control text-sm font-medium transition ${
              tab === t ? 'bg-surface-3 text-fg' : 'text-fg-muted hover:bg-surface-2'
            }`}
          >
            {t === 'chat' ? m.chat : `${m.people} · ${p.members.length}`}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`panel-${tab}`}
        aria-labelledby={`tab-${tab}`}
        className="flex min-h-0 flex-1 flex-col"
      >
        {tab === 'chat' ? <Chat {...p} /> : <People {...p} />}
      </div>
    </aside>
  )
}

function Chat({ client, me, chat, host }: Props) {
  const [text, setText] = useState('')
  const listRef = useRef<HTMLOListElement>(null)
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [chat.length])

  function submit(e: FormEvent) {
    e.preventDefault()
    const t = text.trim()
    if (!t) return
    client.chat(t)
    setText('')
  }

  return (
    <>
      <ol
        ref={listRef}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4"
        aria-live="polite"
        aria-label="Messages"
      >
        {chat.length === 0 && (
          <li className="py-8 text-center text-sm text-fg-subtle">{m.noChat}</li>
        )}
        {chat.map((c) => (
          <li key={c.seq} className="animate-fade-in">
            <div className="flex items-baseline gap-2">
              <span
                className={`text-sm font-semibold ${c.from === me ? 'text-accent-text' : 'text-fg'}`}
              >
                {c.name}
                {c.from === me && <span className="sr-only"> ({m.you})</span>}
              </span>
              {/* Marked by member id, so someone using the host's name is not shown as host. */}
              {c.from === host && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-accent-text">
                  <Crown className="size-3" aria-hidden /> {m.host}
                </span>
              )}
              <time className="text-xs text-fg-subtle" dateTime={new Date(c.at).toISOString()}>
                {new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(
                  c.at,
                )}
              </time>
            </div>
            {/* Rendered as a text node only. Never as HTML. */}
            <p className="mt-0.5 text-sm break-words whitespace-pre-wrap text-fg-muted">{c.text}</p>
          </li>
        ))}
      </ol>
      <form onSubmit={submit} className="flex gap-2 border-t border-line p-3">
        <label htmlFor="chat-input" className="sr-only">
          {m.chatPlaceholder}
        </label>
        <input
          id="chat-input"
          value={text}
          maxLength={LIMITS.chatText}
          onChange={(e) => setText(e.target.value)}
          placeholder={m.chatPlaceholder}
          autoComplete="off"
          className="h-11 min-w-0 flex-1 rounded-full border border-line bg-surface-2 px-4 text-sm focus:border-accent"
        />
        <button
          type="submit"
          aria-label={m.send}
          className="grid size-11 shrink-0 place-items-center rounded-full text-accent-fg brand-gradient disabled:opacity-50"
          disabled={!text.trim()}
        >
          <Send className="size-4" />
        </button>
      </form>
    </>
  )
}

const STATUS_STYLE: Record<string, string> = {
  in_sync: 'bg-success/15 text-success',
  resyncing: 'bg-info/15 text-info',
  behind: 'bg-warning/15 text-warning',
  ahead: 'bg-warning/15 text-warning',
  buffering: 'bg-warning/15 text-warning',
  ad: 'bg-warning/15 text-warning',
  wrong_title: 'bg-danger/15 text-danger',
  seeking: 'bg-info/15 text-info',
  no_player: 'bg-surface-3 text-fg-muted',
  away: 'bg-surface-3 text-fg-muted',
}

export function statusOf(member: Member): { key: keyof typeof m.status; label: string } {
  let key: keyof typeof m.status
  if (member.away) key = 'away'
  else if (member.status !== 'ready') key = member.status
  else key = member.sync
  let label: string = m.status[key]
  if ((key === 'behind' || key === 'ahead') && member.drift !== null) {
    label = `${label} ${(Math.abs(member.drift) / 1000).toFixed(1)} s`
  }
  return { key, label }
}

function People({ client, me, host, members }: Props) {
  const isHost = me !== null && me === host
  return (
    <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2" aria-label={m.people}>
      {members.map((mem) => {
        const st = statusOf(mem)
        return (
          <li
            key={mem.id}
            className="group flex flex-wrap items-center gap-3 rounded-control px-2 py-2 hover:bg-surface-2"
          >
            <Avatar name={mem.name} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-medium">{mem.name}</span>
                {mem.id === me && <span className="text-xs text-fg-subtle">({m.you})</span>}
                {mem.id === host && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent-text">
                    <Crown className="size-3" aria-hidden /> {m.host}
                  </span>
                )}
              </div>
              <span
                className={`mt-0.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_STYLE[st.key]}`}
              >
                <span aria-hidden className="size-1.5 rounded-full bg-current" />
                {st.label}
              </span>
            </div>
            {mem.voice.mic ? (
              <Mic className="size-4 text-fg-muted" aria-label="Microphone on" />
            ) : (
              <MicOff className="size-4 text-fg-subtle" aria-label="Microphone off" />
            )}
            {isHost && mem.id !== me && (
              <PersonActions
                name={mem.name}
                onMakeHost={() => client.makeHost(mem.id)}
                onRemove={() => client.kick(mem.id)}
              />
            )}
          </li>
        )
      })}
    </ul>
  )
}

const HUES = [12, 32, 160, 200, 260, 300, 340]

export function Avatar({ name, size = 'md' }: { name: string; size?: 'md' | 'lg' }) {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  const hue = HUES[h % HUES.length]
  return (
    <span
      aria-hidden
      className={`grid shrink-0 place-items-center rounded-full font-semibold text-white ${
        size === 'lg' ? 'size-14 text-xl' : 'size-9 text-sm'
      }`}
      style={{
        background: `linear-gradient(135deg, hsl(${hue} 70% 50%), hsl(${(hue! + 40) % 360} 70% 45%))`,
      }}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  )
}

/** Host actions for one person. Removing bans them from this link, so it asks first. */
function PersonActions(p: { name: string; onMakeHost: () => void; onRemove: () => void }) {
  const [confirming, setConfirming] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (confirming) cancelRef.current?.focus()
  }, [confirming])
  if (confirming) {
    return (
      <div role="alert" className="flex basis-full flex-wrap items-center gap-2 text-sm">
        {/* The question gets its own line, so neither it nor the button is squeezed on phones. */}
        <span className="basis-full">{m.removeConfirm(p.name)}</span>
        <button
          onClick={p.onRemove}
          className="h-11 rounded-full bg-danger px-4 font-semibold text-on-danger hover:brightness-110"
        >
          {m.remove} {p.name}
        </button>
        <button
          ref={cancelRef}
          onClick={() => setConfirming(false)}
          className="h-11 rounded-full bg-surface-3 px-4 font-medium"
        >
          {m.cancel}
        </button>
      </div>
    )
  }
  return (
    <div className="flex gap-1">
      <button
        onClick={p.onMakeHost}
        className="grid size-11 place-items-center rounded-full text-fg-muted hover:bg-surface-3 hover:text-fg"
        aria-label={`${m.makeHost}: ${p.name}`}
        title={m.makeHost}
      >
        <Crown className="size-4" />
      </button>
      <button
        onClick={() => setConfirming(true)}
        className="grid size-11 place-items-center rounded-full text-danger hover:bg-surface-3"
        aria-label={`${m.remove}: ${p.name}`}
        title={m.remove}
      >
        <UserMinus className="size-4" />
      </button>
    </div>
  )
}
