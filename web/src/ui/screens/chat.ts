// ON4KST chat screen, opened from a VHF-contest log (header bubble, Alt+O, O ⏎). Two
// tabs: the messages (all, or only to me) and the stations (distance / bearing from the
// log's locator, worked on the log's band). A tap on a message or a station puts
// "@CALL " into the line at the bottom; Sked fills in the sked request, Log goes back to
// the log with the call and locator typed in. A long press (or ⋯ on a station) opens
// the station's detail: its data, a line that writes to it, its messages, and — out of
// the way of contest work — Mute and Report. Muted stations are hidden here and everywhere else. Text from the
// chat is only ever set as text, never as HTML.

import { LiveDb, PROFILES, SKED_DEFAULT, baseCall, combineSources, emptySuggestions, expandSked, isDupe, kstStations, locatorToSet, qrvLabels, readLogFile, apText, roomForBand, unionQrv } from '../../core/index'
import type { KstEntry, KstRoom, KstSort, KstStation, LogMeta, Qso, SuggestionSource } from '../../core/index'
import type { KQSOPlatform } from '../../platform/index'
import type { Screen } from '../app'
import { BUNDLED_DB_SETTING, bundledSource } from '../bundled-db'
import { el, button, onLongPress } from '../dom'
import { t } from '../i18n'
import { KST_SETTINGS, kstConsentPanel, kstReportMailto, kstStatus, notSentWhy } from '../kst'
import type { KstController } from '../kst'
import { airHint, airStations } from '../station-air'
import type { StationAirController } from '../station-air'
import type { MapAim } from './map'

export interface ChatNav {
  back(): void
  /** Back to the log with this line typed in ("OK1ABC JN79US"). */
  toLog(line: string): void
  /** The map with the path to a station; Back comes with the draft. */
  toMap(aim: MapAim, draft: ChatDraft): void
}

/** What was open and being written, for coming back from the map. */
export interface ChatDraft {
  readonly line: string
  readonly detail: { call: string; picked?: KstEntry | undefined } | undefined
}

/** What the log is on now: the band picks the room and what counts as worked; QRG / mode fill the sked request. */
export interface ChatContext {
  readonly band: string
  readonly mode: string
  readonly freqMHz: string | undefined
}

// Kept while the app runs: coming back shows the same tab (sort and filters are in the controller).
let tab: 'messages' | 'stations' = 'messages'
/** Messages drawn in the list (the newest). */
const SHOWN_MAX = 500
let onlyMe = false

const ROOMS: readonly KstRoom[] = [1, 2, 3]
const ROOM_LABEL = { 1: 'kst.room1', 2: 'kst.room2', 3: 'kst.room3' } as const
const pad2 = (n: number): string => (n < 10 ? '0' + n : String(n))
const hhmm = (ts: number): string => {
  const d = new Date(ts * 1000)
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

export class ChatScreen implements Screen {
  private readonly root = el('div', 'screen screen--list screen--chat')
  private readonly statusEl = el('div', 'about chat-status')
  private readonly roomsEl = el('div', 'segmented')
  private readonly locEl = el('div', 'chat-loc')
  private readonly tabsEl = el('div', 'segmented')
  private readonly toolsEl = el('div', 'segmented segmented--wrap chat-tools')
  // Stations: the farthest km. Kept across renders (a frame comes with every message), so
  // typing in it isn't cut off; only the buttons before it are rebuilt.
  private readonly kmEl = el('span', 'chat-km')
  private readonly kmMax = kmInput()
  private readonly bodyEl = el('div', 'chat-body')
  /** The detail's station data and buttons; the write line goes right under it. */
  private readonly detailTopEl = el('div', 'chat-detail chat-detail-top')
  private readonly composeEl = el('div', 'chat-compose')
  private readonly input = el('input', 'field-input chat-input')
  private readonly noticeEl = el('div', 'about')
  private meta: LogMeta | undefined
  private qsos: Qso[] = []
  /** The callsign database (QRV bands), as on the logging screen. */
  private db: SuggestionSource = emptySuggestions
  private sked = SKED_DEFAULT
  private unsubscribe: (() => void) | undefined
  private unsubscribeAir: (() => void) | undefined
  private frame = 0
  /** The station whose detail is open; `picked` = the message it was opened from (for Report). */
  private detail: ChatDraft['detail']
  private gone = false // left while init() was still reading

  constructor(
    private readonly platform: KQSOPlatform,
    private readonly kst: KstController,
    private readonly air: StationAirController,
    private readonly logId: string,
    private readonly ctx: ChatContext,
    private readonly nav: ChatNav,
    draft?: ChatDraft,
  ) {
    this.input.value = draft?.line ?? ''
    this.detail = draft?.detail
  }

  mount(host: HTMLElement): void {
    const bar = el('div', 'bar')
    bar.append(button(`‹ ${t('common.back')}`, () => this.nav.back(), 'hdr-nav'), el('b', 'title', t('kst.title')))
    this.input.type = 'text'
    this.input.autocomplete = 'off'
    this.input.spellcheck = false
    this.input.enterKeyHint = 'send'
    this.input.placeholder = t('kst.placeholder')
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        this.send()
      } else if (e.key === 'Escape' && this.input.value === '') {
        if (this.detail) this.closeDetail()
        else this.nav.back()
      }
    })
    this.kmMax.addEventListener('input', () => this.kst.setView({ maxKm: kmValue(this.kmMax) }))
    this.kmEl.append(t('kst.kmMax'), this.kmMax, 'km')
    this.composeEl.append(this.input, button(t('kst.send'), () => this.send(), 'btn'))
    this.detailTopEl.hidden = true
    this.root.replaceChildren(bar, this.roomsEl, this.statusEl, this.locEl, this.tabsEl, this.toolsEl, this.detailTopEl, this.bodyEl, this.noticeEl, this.composeEl)
    host.replaceChildren(this.root)
    this.unsubscribe = this.kst.subscribe(() => this.schedule())
    this.unsubscribeAir = this.air.subscribe(() => this.schedule())
    void this.init()
  }

  unmount(): void {
    this.gone = true
    this.unsubscribe?.()
    this.unsubscribeAir?.()
    this.air.close()
    cancelAnimationFrame(this.frame)
  }

  private async init(): Promise<void> {
    const { meta, qsos } = readLogFile(await this.platform.readLog(this.logId))
    this.meta = meta
    this.qsos = qsos
    this.sked = (await this.platform.getSetting(KST_SETTINGS.sked)) || SKED_DEFAULT
    const setId = PROFILES[meta.profile].bundledDb
    const useBundled = (await this.platform.getSetting(BUNDLED_DB_SETTING)) !== '0'
    this.db = combineSources(setId && useBundled ? bundledSource(setId) : null, LiveDb.fromText(await this.platform.readCallDb()))
    if (this.gone) return
    await this.air.open()
    if (this.gone) return
    const room = roomForBand(this.ctx.band)
    if (room) this.kst.setRoom(room)
    if (!this.kst.wanted && this.kst.link !== 'on') await this.kst.connect(meta.myCall)
    if (this.gone) return
    this.render()
    this.input.focus({ preventScroll: true })
  }

  /** Many frames come at once (the station list at login): one render per animation frame. */
  private schedule(): void {
    if (this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.render()
    })
  }

  private render(): void {
    const k = this.kst
    this.statusEl.textContent = kstStatus(k)
    this.roomsEl.replaceChildren(
      ...ROOMS.map((r) => {
        const b = button(t(ROOM_LABEL[r]), () => k.setRoom(r), 'btn btn--small')
        b.setAttribute('aria-pressed', String(k.room === r))
        return b
      }),
    )
    this.renderLoc()
    // Before the first connection: the rules, and Agree connects.
    const consent = k.link === 'failed' && k.reason === 'consent'
    this.tabsEl.hidden = consent || this.detail !== undefined
    if (consent) {
      this.toolsEl.replaceChildren()
      this.bodyEl.replaceChildren(kstConsentPanel(k, () => void k.connect(this.meta?.myCall ?? '')))
      return
    }
    this.input.placeholder = this.detail ? t('kst.placeholderTo', { call: this.detail.call }) : t('kst.placeholder')
    this.placeCompose()
    const view = k.view
    const all = kstStations(k.chat, this.meta?.myGrid ?? '', (c) => this.worked(c)).filter((s) => !k.isMuted(s.call))
    const shown = airStations(this.air, all, view, {
      grid: this.meta?.myGrid ?? '',
      band: this.ctx.band,
      qrv: (c) => unionQrv(this.db.lookup(baseCall(c))?.qrv, k.qrvOf(c)),
      also: this.detail && k.chat.users.get(this.detail.call)?.loc,
    })
    if (this.detail) return this.renderDetail(this.detail.call, this.detail.picked)
    const unread = k.unread > 0 ? ` (${k.unread})` : ''
    this.tabsEl.replaceChildren(
      this.toggle(t('kst.messages') + unread, tab === 'messages', () => (tab = 'messages')),
      this.toggle(t('kst.stations'), tab === 'stations', () => (tab = 'stations')),
    )
    if (tab === 'messages') this.renderMessages()
    else this.renderStations(shown)
  }

  /** ON4KST has me in another locator than the log: say so, one tap sends /SETLOC. */
  private renderLoc(): void {
    const k = this.kst
    const want = k.link === 'on' && this.meta ? locatorToSet(k.locator, this.meta.myGrid) : undefined
    this.locEl.hidden = want === undefined
    if (!want) return this.locEl.replaceChildren()
    this.locEl.replaceChildren(
      el('span', undefined, t('kst.locDiffers', { kst: k.locator ?? '', log: want })),
      button(t('kst.setLoc', { loc: want }), () => {
        if (!k.setLocator(want)) this.noticeEl.textContent = notSentWhy(k)
      }, 'btn btn--small'),
    )
  }

  /** The write line: under the detail's buttons while a station is open, else at the
   *  bottom. Moved only when that changes (a moved input loses focus). */
  private placeCompose(): void {
    this.detailTopEl.hidden = this.detail === undefined
    if (this.detail) {
      if (this.composeEl.previousElementSibling !== this.detailTopEl) this.detailTopEl.after(this.composeEl)
    } else if (this.composeEl.parentNode !== this.root || this.root.lastElementChild !== this.composeEl) {
      this.root.append(this.composeEl)
      this.detailTopEl.replaceChildren()
    }
  }

  private toggle(label: string, on: boolean, set: () => void): HTMLButtonElement {
    const b = button(label, () => {
      set()
      this.render()
    }, 'btn btn--small')
    b.setAttribute('aria-pressed', String(on))
    return b
  }

  private renderMessages(): void {
    this.kst.markRead()
    this.toolsEl.replaceChildren(this.toggle(t('kst.onlyMe'), onlyMe, () => (onlyMe = !onlyMe)))
    const stick = this.bodyEl.scrollHeight - this.bodyEl.scrollTop - this.bodyEl.clientHeight < 40
    const k = this.kst
    // The chat keeps more than is worth drawing on every message: all of "only to me", the
    // newest SHOWN_MAX of the rest.
    const msgs = k.chat.messages.filter((m) => !k.isMuted(m.call) && (!onlyMe || k.chat.isPersonal(m))).slice(onlyMe ? 0 : -SHOWN_MAX)
    if (msgs.length === 0) {
      this.bodyEl.replaceChildren(el('div', 'about', t('kst.empty')))
      return
    }
    const list = el('ol', 'chat-msgs')
    list.append(...msgs.map((m) => this.messageRow(m)))
    this.bodyEl.replaceChildren(list)
    if (stick) this.bodyEl.scrollTop = this.bodyEl.scrollHeight
  }

  /** A tap addresses the other station; a long press opens its detail (`picked` = this message). */
  private messageRow(m: KstEntry, picked = false): HTMLElement {
    const mine = this.kst.chat.isMe(m.call)
    const other = mine ? m.to : m.call
    const li = el('li')
    // Already worked on the log's band: grey, so the stations still to work stand out.
    const worked = other !== undefined && this.worked(baseCall(other))
    const cls = ['chat-msg', m.forMe ? 'chat-msg--me' : '', m.mentionsMe ? 'chat-msg--mention' : '', mine ? 'chat-msg--mine' : '', worked ? 'chat-msg--worked' : '', picked ? 'chat-msg--picked' : '']
    const b = button('', () => this.address(other), cls.filter(Boolean).join(' '))
    if (other) onLongPress(b, () => this.openDetail(other, mine ? undefined : m))
    b.append(el('span', 'chat-time', hhmm(m.ts)), ' ', el('b', undefined, m.call))
    if (m.to) b.append(` → ${m.to}`)
    b.append(`: ${m.text}`)
    li.append(b)
    return li
  }

  private renderStations(shown: readonly KstStation[]): void {
    const k = this.kst
    const v = k.view
    // The active sort again = the other direction.
    const sortBtn = (by: KstSort, label: string): HTMLButtonElement =>
      this.toggle(v.sort === by ? `${label} ${v.desc ? '▼' : '▲'}` : label, v.sort === by, () =>
        k.setView(v.sort === by ? { desc: !v.desc } : { sort: by, desc: false }),
      )
    const tools = [
      sortBtn('call', 'CALL'),
      sortBtn('loc', 'LOC'),
      sortBtn('km', 'km'),
      sortBtn('az', 'az°'),
      ...(this.air.enabled ? [sortBtn('air', 'AS')] : []),
      this.toggle(t('kst.hideWorked'), v.hideWorked, () => k.setView({ hideWorked: !v.hideWorked })),
      this.toggle(t('kst.hideAway'), v.hideAway, () => k.setView({ hideAway: !v.hideAway })),
      ...(this.air.enabled ? [this.toggle(t('air.only'), v.onlyAir, () => k.setView({ onlyAir: !v.onlyAir }))] : []),
    ]
    // The buttons go before the km fields without moving them (a moved input loses focus).
    if (this.kmEl.parentNode !== this.toolsEl) {
      this.kmMax.value = v.maxKm !== null ? String(v.maxKm) : ''
      this.toolsEl.replaceChildren(this.kmEl)
    }
    while (this.toolsEl.firstChild !== this.kmEl) this.toolsEl.firstChild!.remove()
    this.kmEl.before(...tools)
    const table = el('table', 'chat-stations')
    // Narrow: no room beside the buttons, so the aircraft goes under the call.
    const narrow = this.root.clientWidth < 600
    for (const s of shown) {
      const row = this.stationRow(s, narrow)
      table.append(row)
      if (!narrow || !s.air) continue
      row.classList.add('chat-st--air')
      const under = el('tr')
      const td = el('td')
      td.colSpan = row.children.length
      td.append(airHint(s.air, 'btn btn--small', () => this.toMap(s)))
      under.append(td)
      table.append(under)
    }
    this.bodyEl.replaceChildren(table)
  }

  private stationRow(s: KstStation, narrow: boolean): HTMLElement {
    const tr = el('tr', ['chat-st', s.worked ? 'chat-st--worked' : '', s.away ? 'chat-st--away' : '', s.isNew ? 'chat-st--new' : ''].filter(Boolean).join(' '))
    const call = el('td', 'chat-st-call', s.call)
    tr.append(
      call,
      el('td', undefined, s.loc),
      el('td', 'num', s.km !== undefined ? String(s.km) : ''),
      el('td', 'num', s.az !== undefined ? `${s.az}°` : ''),
      this.qrvEl(s.call, 'td'),
      el('td', 'chat-st-name', s.name),
    )
    const acts = el('td', 'chat-st-acts')
    if (s.air && !narrow) acts.append(airHint(s.air, 'btn btn--small', () => this.toMap(s)))
    acts.append(
      button(t('kst.sked'), () => this.address(s.call, this.skedText(s.loc)), 'btn btn--small'),
      button(t('kst.toLog'), () => this.toLog(s), 'btn btn--small'),
    )
    const more = button('⋯', () => this.openDetail(s.call), 'btn btn--small chat-st-more')
    more.title = t('kst.details')
    more.setAttribute('aria-label', t('kst.details'))
    acts.append(more)
    tr.append(acts)
    for (const td of Array.from(tr.children).slice(0, 6)) td.addEventListener('click', () => this.address(s.call))
    onLongPress(tr, () => this.openDetail(s.call))
    return tr
  }

  /** The other bands the chat and the callsign database know the station on ("2 70 23";
   *  worked ones struck out), as on the logging screen. */
  private qrvEl(call: string, tag: 'td' | 'div'): HTMLElement {
    const bc = baseCall(call)
    const box = el(tag, tag === 'td' ? 'chat-st-qrv' : 'qrv')
    const bands = qrvLabels(unionQrv(this.db.lookup(bc)?.qrv, this.kst.qrvOf(call)), this.ctx.band)
    bands.forEach(({ band, label }, i) => {
      if (i > 0) box.append(' ')
      box.append(this.workedOn(bc, band) ? el('s', undefined, label) : label)
    })
    return box
  }

  private toLog(s: { call: string; loc: string }): void {
    this.nav.toLog(`${baseCall(s.call)} ${s.loc}`.trim())
  }

  private openDetail(call: string, picked?: KstEntry): void {
    this.detail = { call, picked }
    // "@CALL " left in the line from a tap: the detail addresses it already.
    if (/^@\S*\s*$/.test(this.input.value)) this.input.value = ''
    this.render()
    this.bodyEl.scrollTop = 0
  }

  private closeDetail(): void {
    this.detail = undefined
    this.render()
  }

  /** One station: its data and actions, its messages (also while muted, to report them),
   *  and Mute / Report at the bottom, away from Sked / Log. */
  private renderDetail(call: string, picked: KstEntry | undefined): void {
    const k = this.kst
    const bc = baseCall(call)
    const all = kstStations(k.chat, this.meta?.myGrid ?? '', (c) => this.worked(c))
    const s = all.find((x) => x.call === call) ?? all.find((x) => baseCall(x.call) === bc)
    const msgs = k.chat.messages.filter((m) => baseCall(m.call) === bc || (m.to !== undefined && baseCall(m.to) === bc)).slice(-30)
    const name = s?.name ?? picked?.name ?? msgs.find((m) => baseCall(m.call) === bc)?.name ?? ''
    const muted = k.isMuted(call)
    this.toolsEl.replaceChildren(button(`‹ ${t('kst.stations')}`, () => this.closeDetail(), 'btn btn--small'))

    const head = el('div', 'chat-detail-head')
    head.append(el('b', 'chat-st-call', s?.call ?? call))
    if (name) head.append(' ', el('span', 'chat-detail-name', name))
    const facts: string[] = []
    if (s) {
      if (s.loc) facts.push(s.loc)
      if (s.km !== undefined) facts.push(`${s.km} km`)
      if (s.az !== undefined) facts.push(`${s.az}°`)
      facts.push(t(s.worked ? 'kst.worked' : 'kst.notWorked', { band: this.ctx.band }))
      if (s.away) facts.push(t('kst.away'))
    } else facts.push(t('kst.left'))
    if (muted) facts.push(t('kst.mutedNote'))
    // No Write button: the line at the bottom writes to this station already.
    const acts = el('div', 'segmented')
    acts.append(
      button(t('kst.sked'), () => {
        this.input.value = this.skedText(s?.loc)
        this.input.focus()
      }, 'btn btn--small'),
    )
    if (s) acts.append(button(t('kst.toLog'), () => this.toLog(s), 'btn btn--small'))
    const ap = s && this.air.get(s.loc)
    if (ap) acts.append(airHint(ap, 'btn btn--small', () => this.toMap(s)))

    const list = el('ol', 'chat-msgs')
    list.append(...msgs.map((m) => this.messageRow(m, m === picked)))

    const report = el('a', 'btn btn--small', t('kst.report'))
    report.href = kstReportMailto({ call: s?.call ?? call, name, room: k.room, me: k.call, picked, messages: msgs.filter((m) => baseCall(m.call) === bc) })
    const mod = el('div', 'chat-detail-mod')
    const modActs = el('div', 'segmented')
    modActs.append(
      button(t(muted ? 'kst.unmute' : 'kst.mute'), () => {
        k.setMuted(call, !muted)
        this.render()
      }, 'btn btn--small'),
      report,
    )
    mod.append(modActs, el('div', 'about', t('kst.modHint')))

    const qrv = this.qrvEl(call, 'div')
    if (qrv.childNodes.length) qrv.prepend('QRV ')
    this.detailTopEl.replaceChildren(head, el('div', 'about', facts.join(' · ')), ...(qrv.childNodes.length ? [qrv] : []), acts)
    const box = el('div', 'chat-detail')
    box.append(msgs.length ? list : el('div', 'about', t('kst.noMsgs')), mod)
    this.bodyEl.replaceChildren(box)
  }

  private worked(call: string): boolean {
    return this.workedOn(call, this.ctx.band)
  }

  private workedOn(call: string, band: string): boolean {
    const contest = this.meta ? PROFILES[this.meta.profile].contest : true
    return isDupe(this.qsos, call, band, contest ? undefined : this.ctx.mode)
  }

  private toMap(s: { call: string; loc: string }): void {
    this.nav.toMap({ call: baseCall(s.call), loc: s.loc, band: this.ctx.band }, { line: this.input.value, detail: this.detail })
  }

  private skedText(loc: string | undefined): string {
    const c = this.ctx
    return expandSked(this.sked, { qrgMHz: c.freqMHz, skedQrg: this.kst.skedQrg(c.band), mode: c.mode, loc: this.meta?.myGrid ?? '', ap: apText(loc ? this.air.get(loc) : undefined) })
  }

  /** "@CALL " (+ text) into the line, ready to finish and send. */
  private address(call: string | undefined, text = ''): void {
    if (!call) return
    this.input.value = `@${call} ${text}`
    this.input.focus()
    this.input.setSelectionRange(this.input.value.length, this.input.value.length)
  }

  private send(): void {
    const k = this.kst
    const typed = this.input.value.trim()
    if (!typed) return
    // In a station's detail plain text goes to that station; @… and /commands as typed.
    const line = this.detail && !/^[@/]/.test(typed) ? `@${this.detail.call} ${typed}` : this.input.value
    if (k.send(line)) {
      this.input.value = ''
      this.noticeEl.textContent = ''
    } else this.noticeEl.textContent = notSentWhy(k, line)
  }
}

function kmInput(): HTMLInputElement {
  const i = el('input', 'field-input chat-km-input')
  i.type = 'text'
  i.inputMode = 'numeric'
  i.autocomplete = 'off'
  i.placeholder = '∞'
  return i
}

/** The field's whole km, null (no limit) when empty or not a number. */
function kmValue(i: HTMLInputElement): number | null {
  const n = Number.parseInt(i.value.trim(), 10)
  return Number.isFinite(n) && n >= 0 ? n : null
}
