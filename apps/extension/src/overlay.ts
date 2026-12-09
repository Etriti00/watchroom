import { REACTIONS, type ChatMessage, type Member, type Reaction } from '@watchroom/protocol'

const EMOJI: Record<Reaction, string> = {
  heart: '❤️',
  laugh: '😂',
  wow: '😮',
  clap: '👏',
  fire: '🔥',
  sad: '😢',
  up: '👍',
  eyes: '👀',
}

const CSS = `
:host { all: initial; }
* { box-sizing: border-box; font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
.wrap { position: fixed; right: 16px; bottom: 88px; z-index: 2147483646; color: #f4f4f7; }
.pill { display: inline-flex; align-items: center; gap: 8px; height: 44px; padding: 0 18px; border: 0; border-radius: 999px;
  background: linear-gradient(135deg, #ff6b4a, #ffb547); color: #0b0b10; font-weight: 600; font-size: 14px; cursor: pointer;
  box-shadow: 0 10px 40px -10px rgba(255,107,74,.6); }
.pill:focus-visible, button:focus-visible, input:focus-visible { outline: 2px solid #ffb547; outline-offset: 2px; }
.panel { width: 320px; max-height: 60vh; display: flex; flex-direction: column; border-radius: 18px; overflow: hidden;
  background: rgba(20,20,28,.94); border: 1px solid #2e2e3d; box-shadow: 0 20px 60px -20px rgba(0,0,0,.7); backdrop-filter: blur(12px); }
.head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #2e2e3d; font-size: 13px; }
.brand { width: 22px; height: 22px; border-radius: 7px; background: linear-gradient(135deg, #ff6b4a, #ffb547); display: grid; place-items: center; color: #0b0b10; font-size: 11px; }
.chip { margin-left: auto; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; background: rgba(61,220,151,.15); color: #3ddc97; }
.chip.warn { background: rgba(255,204,77,.15); color: #ffcc4d; }
.icon { width: 30px; height: 30px; border: 0; border-radius: 999px; background: transparent; color: #a4a4b5; cursor: pointer; font-size: 16px; }
.icon:hover { background: #262633; color: #f4f4f7; }
.people { padding: 6px 12px; font-size: 12px; color: #a4a4b5; border-bottom: 1px solid #2e2e3d; }
.notice { margin: 8px 12px 0; padding: 8px 10px; border-radius: 10px; background: rgba(255,92,122,.12); color: #ffb3c1; font-size: 12px; display: flex; gap: 8px; align-items: center; }
.notice button { margin-left: auto; border: 0; border-radius: 999px; padding: 4px 10px; background: #ff6b4a; color: #0b0b10; font-weight: 600; cursor: pointer; }
ol { list-style: none; margin: 0; padding: 8px 12px; overflow-y: auto; flex: 1; min-height: 80px; font-size: 13px; }
li { margin: 0 0 8px; } .name { font-weight: 600; } .me { color: #ffb547; } .text { color: #c9c9d6; white-space: pre-wrap; word-break: break-word; }
.react { display: flex; gap: 2px; padding: 4px 8px; border-top: 1px solid #2e2e3d; }
.react button { width: 34px; height: 34px; border: 0; border-radius: 999px; background: transparent; font-size: 18px; cursor: pointer; }
.react button:hover { background: #262633; transform: scale(1.15); }
form { display: flex; gap: 6px; padding: 8px; border-top: 1px solid #2e2e3d; }
input { flex: 1; min-width: 0; height: 36px; border-radius: 999px; border: 1px solid #2e2e3d; background: #1c1c27; color: #f4f4f7; padding: 0 12px; font-size: 13px; outline: none; }
.send { height: 36px; padding: 0 14px; border: 0; border-radius: 999px; background: linear-gradient(135deg, #ff6b4a, #ffb547); color: #0b0b10; font-weight: 600; cursor: pointer; }
.floats { position: fixed; inset: 0; pointer-events: none; z-index: 2147483645; overflow: hidden; }
.float { position: absolute; bottom: 40px; font-size: 40px; animation: up 2.4s cubic-bezier(.22,1,.36,1) forwards; }
@keyframes up { 0% { transform: translateY(0) scale(.6); opacity: 0 } 12% { transform: translateY(-20px) scale(1.15); opacity: 1 } 100% { transform: translateY(-260px); opacity: 0 } }
@media (prefers-reduced-motion: reduce) { .float { animation: none; opacity: .9 } }
.hidden { display: none !important; }
`

export interface OverlayHandlers {
  onUse(): void
  onChat(text: string): void
  onReact(e: Reaction): void
  onOpenTitle(): void
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

/** Shadow DOM overlay on the streaming page. Every piece of remote text is set as a text node. */
export class Overlay {
  private host = document.createElement('watchroom-overlay')
  // Closed so the streaming site's own scripts cannot read party chat. Only the E2E build
  // opens it, because Playwright cannot reach into closed shadow roots.
  private root = this.host.attachShadow({
    mode: import.meta.env.MODE === 'e2e' ? 'open' : 'closed',
  })
  private wrap = el('div', 'wrap')
  private pill = el('button', 'pill', '▶  Watch with your party')
  private panel = el('div', 'panel hidden')
  private chip = el('span', 'chip', 'Connecting')
  private people = el('div', 'people')
  private notice = el('div', 'notice hidden')
  private list = el('ol')
  private floats = el('div', 'floats')
  private collapsed = false

  constructor(private readonly h: OverlayHandlers) {
    const style = el('style')
    style.textContent = CSS
    this.root.append(style, this.floats, this.wrap)
    this.pill.type = 'button'
    this.pill.addEventListener('click', () => this.h.onUse())
    this.wrap.append(this.pill, this.panel)
    this.buildPanel()
    document.documentElement.append(this.host)
    // Follow the site's player into fullscreen so the overlay stays visible.
    document.addEventListener('fullscreenchange', () => {
      const target = document.fullscreenElement ?? document.documentElement
      if (this.host.parentElement !== target) target.append(this.host)
    })
  }

  private buildPanel(): void {
    const head = el('div', 'head')
    const brand = el('span', 'brand', '▶')
    brand.setAttribute('aria-hidden', 'true')
    const collapse = el('button', 'icon', '–')
    collapse.type = 'button'
    collapse.setAttribute('aria-label', 'Collapse Watchroom panel')
    collapse.addEventListener('click', () => this.setCollapsed(!this.collapsed))
    head.append(brand, el('strong', '', 'Watchroom'), this.chip, collapse)

    const openBtn = el('button', '', 'Open it')
    openBtn.type = 'button'
    openBtn.addEventListener('click', () => this.h.onOpenTitle())
    this.notice.append(el('span', '', 'The party is watching a different title.'), openBtn)

    this.list.setAttribute('aria-live', 'polite')
    this.list.setAttribute('aria-label', 'Party chat')

    const react = el('div', 'react')
    react.setAttribute('role', 'group')
    react.setAttribute('aria-label', 'Reactions')
    for (const r of REACTIONS.slice(0, 6)) {
      const b = el('button', '', EMOJI[r])
      b.type = 'button'
      b.setAttribute('aria-label', `React ${r}`)
      b.addEventListener('click', () => this.h.onReact(r))
      react.append(b)
    }

    const form = el('form')
    const input = el('input')
    input.placeholder = 'Say something nice'
    input.maxLength = 500
    input.setAttribute('aria-label', 'Chat message')
    // Keep the site's keyboard shortcuts from firing while typing.
    input.addEventListener('keydown', (e) => e.stopPropagation())
    const send = el('button', 'send', 'Send')
    send.type = 'submit'
    form.append(input, send)
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      const t = input.value.trim()
      if (!t) return
      this.h.onChat(t)
      input.value = ''
    })
    this.panel.append(head, this.people, this.notice, this.list, react, form)
  }

  private setCollapsed(v: boolean): void {
    this.collapsed = v
    for (const c of [
      this.people,
      this.list,
      this.panel.querySelector('.react'),
      this.panel.querySelector('form'),
    ]) {
      c?.classList.toggle('hidden', v)
    }
  }

  showPill(): void {
    this.pill.classList.remove('hidden')
    this.panel.classList.add('hidden')
  }

  showPanel(): void {
    this.pill.classList.add('hidden')
    this.panel.classList.remove('hidden')
  }

  setStatus(text: string, warn: boolean): void {
    this.chip.textContent = text
    this.chip.classList.toggle('warn', warn)
  }

  setMembers(members: Member[]): void {
    this.people.textContent =
      members.length === 1
        ? 'Just you so far'
        : `${members.length} watching: ${members.map((x) => x.name).join(', ')}`
  }

  setWrongTitle(on: boolean): void {
    this.notice.classList.toggle('hidden', !on)
  }

  setChat(chat: ChatMessage[], me: string | null): void {
    const recent = chat.slice(-30)
    this.list.replaceChildren(
      ...recent.map((c) => {
        const li = el('li')
        li.append(
          el('span', `name${c.from === me ? ' me' : ''}`, c.name),
          el('div', 'text', c.text),
        )
        return li
      }),
    )
    this.list.scrollTop = this.list.scrollHeight
  }

  float(e: Reaction): void {
    const f = el('span', 'float', EMOJI[e])
    f.style.left = `${8 + Math.random() * 84}%`
    this.floats.append(f)
    setTimeout(() => f.remove(), 2500)
  }

  destroy(): void {
    this.host.remove()
  }
}
