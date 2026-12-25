// App shell: owns the platform and swaps full-screen views. No framework — a screen
// is just an object that mounts into the root and cleans up after itself.

import { getPlatform } from '../platform/index'
import type { KQSOPlatform } from '../platform/index'
import { LogListScreen } from './screens/loglist'
import { NewLogScreen } from './screens/newlog'
import { LoggingScreen } from './screens/logging'
import { QsoListScreen } from './screens/qsolist'
import { QsoEditScreen } from './screens/qsoedit'
import { SettingsScreen } from './screens/settings'
import { HelpScreen } from './screens/help'
import { ManualScreen } from './screens/manual'
import { EdiExportScreen } from './screens/ediexport'
import { MapScreen } from './screens/map'
import type { MapAim } from './screens/map'
import { StatsScreen } from './screens/stats'
import { WhatsNewScreen } from './screens/whatsnew'
import { ChatScreen } from './screens/chat'
import type { ChatContext, ChatDraft } from './screens/chat'
import { takeUnseenNotes } from './whatsnew'
import { WHATS_NEW } from '../core/index'
import type { WhatsNewEntry } from '../core/index'
import { trackScreen } from './stats'
import { matchShortcut } from './shortcuts'
import { KeyerController } from './keyer'
import { KstController } from './kst'
import { AirClient, airUrl } from './airscatter'
import { StationAirController } from './station-air'
import { RigController } from './rig'
import { CwDecoderController } from './cw/decoder'

// The open log's screens around the logging one: F5–F12 and Esc (STOP) work there too
// (help / manual: a CQ repeat goes on there, so Esc must stop it).
const LOG_SCREENS: ReadonlySet<string> = new Set(['chat', 'map', 'qsolist', 'stats', 'qsoedit', 'help', 'manual'])

export interface Screen {
  mount(root: HTMLElement): void | Promise<void>
  unmount(): void
}

export class App {
  private readonly platform: KQSOPlatform = getPlatform()
  // Radio and CW keyer: one link each for the whole app, so they survive screen changes.
  // A radio via the keyer rides on the keyer's link (its CI-V tunnel).
  private readonly rig = new RigController(this.platform)
  private readonly keyer = new KeyerController(this.platform, this.rig)
  // ON4KST chat: one link too, it stays up while moving between screens.
  private readonly kst = new KstController(this.platform)
  // Aircraft scatter: one client for the map and the chat's stations (shared profiles).
  private readonly airClient = airUrl() ? new AirClient(airUrl()) : undefined
  private readonly air = new StationAirController(this.platform, this.airClient)
  // CW decoder: keeps listening while moving between the open log's screens (QSO edit,
  // list, chat, Settings); the log list stops it.
  private readonly cw = new CwDecoderController(this.platform)
  private root!: HTMLElement
  private current: Screen | null = null
  private currentName = ''
  // System Back (Android button / gesture, the browser's Back, the iOS edge swipe) does
  // what the screen's own "‹" does. Away from the log list one extra history entry stands
  // for "in the app": Back pops it and calls the screen's back, and the next screen puts
  // it back unless that is the log list, where Back leaves (closes the Android app).
  private back: (() => void) | undefined
  private guarded = false // our extra entry is on top of the history
  private ignorePop = false // the popstate of our own history.back()

  mount(root: HTMLElement): void {
    this.root = root
    window.addEventListener('popstate', () => this.onPopState())
    // Before the screen's own keys (capture): Esc stops the keyer instead of going back.
    window.addEventListener('keydown', (e) => this.onLogScreenKey(e), true)
    // The Android app asks here first on Back (MainActivity): true = the screen went back.
    // Its WebView skips history entries pushed before any tap (What's new at start), so
    // history alone would close the app there.
    const w = window as unknown as { kqsoBack?: () => boolean }
    w.kqsoBack = () => {
      if (!this.back) return false
      this.back()
      return true
    }
    this.rig.attachKeyer(this.keyer.civLink)
    // The keyer's settings first: a radio via the keyer may bring its link up.
    void this.keyer.init().then(() => this.rig.init())
    this.kst.init()
    void this.cw.init()
    void this.start()
  }

  /** Chat, map, QSO list …: the log's macros on F5–F12 (the logging screen handles its
   *  own); Esc stops the keyer while it sends or calls round, or the radio's voice memory. */
  private onLogScreenKey(e: KeyboardEvent): void {
    if (!LOG_SCREENS.has(this.currentName)) return
    const plainEsc = e.key === 'Escape' && !e.altKey && !e.ctrlKey && !e.metaKey
    if (plainEsc && this.rig.voicePlaying) {
      e.preventDefault()
      e.stopPropagation()
      void this.rig.stopVoice()
      return
    }
    if (plainEsc && (this.keyer.sending || this.keyer.repeating)) {
      e.preventDefault()
      e.stopPropagation()
      void this.keyer.stop()
      return
    }
    const sc = matchShortcut(e)
    if (sc?.type === 'memory' && this.keyer.macroKeys?.(sc.index)) {
      e.preventDefault()
      e.stopPropagation()
    }
  }

  /** After an update: the new version's notes once, then the log list. */
  private async start(): Promise<void> {
    const notes = await takeUnseenNotes(this.platform, __APP_VERSION__).catch(() => [])
    if (notes.length > 0) this.showWhatsNew(notes, () => this.showLogList())
    else this.showLogList()
  }

  showWhatsNew(entries: readonly WhatsNewEntry[], back: () => void): void {
    this.show(new WhatsNewScreen(entries, { back }), 'whatsnew', back)
  }

  /** `name` is the anonymous screen name for the web statistics (stats.ts); `back` what
   *  system Back does there — none on the log list. */
  private show(screen: Screen, name: string, back?: () => void): void {
    trackScreen(name)
    this.current?.unmount()
    this.current = screen
    this.currentName = name
    this.back = back
    this.syncHistory()
    void screen.mount(this.root)
  }

  private syncHistory(): void {
    if (this.back && !this.guarded) {
      history.pushState({ kqso: true }, '')
      this.guarded = true
    } else if (!this.back && this.guarded) {
      // Back to the log list by the app's own button: drop the extra entry, so the next
      // Back leaves instead of doing nothing.
      this.guarded = false
      this.ignorePop = true
      history.back()
    }
  }

  private onPopState(): void {
    if (this.ignorePop) {
      this.ignorePop = false
      return
    }
    this.guarded = false
    this.back?.()
  }

  showLogList(): void {
    // No log open: the chat goes offline (in ON4KST too); the chat screen connects it again.
    if (this.kst.wanted || this.kst.link !== 'off') this.kst.disconnect()
    this.cw.setActive(false)
    // No log open: no macros to send, no CQ calling round.
    this.keyer.macroKeys = undefined
    this.keyer.stopRepeat()
    this.show(
      new LogListScreen(this.platform, {
        openLog: (id) => this.showLogging(id),
        newLog: () => this.showNewLog(),
        openSettings: () => this.showSettings(),
        openHelp: () => this.showHelp(() => this.showLogList()),
        exportEdi: (id) => this.showEdiExport(id),
      }),
      'logs',
    )
  }

  showSettings(): void {
    this.show(
      new SettingsScreen(this.platform, this.keyer, this.rig, this.kst, this.cw, {
        back: () => this.showLogList(),
        openHelp: () => this.showHelp(() => this.showSettings()),
        openWhatsNew: () => this.showWhatsNew(WHATS_NEW, () => this.showSettings()),
        openManual: () => this.showManual(() => this.showSettings()),
      }),
      'settings',
      () => this.showLogList(),
    )
  }

  showNewLog(): void {
    this.show(
      new NewLogScreen(this.platform, {
        created: (id) => this.showLogging(id),
        cancel: () => this.showLogList(),
      }),
      'newlog',
      () => this.showLogList(),
    )
  }

  /** `line`: typed in on open (the chat's "Log": call + locator). */
  showLogging(logId: string, line = ''): void {
    this.show(
      new LoggingScreen(this.platform, this.keyer, this.rig, this.kst, this.air, this.cw, logId, {
        toLogList: () => this.showLogList(),
        toQsoList: () => this.showQsoList(logId),
        editQso: (index) => this.showQsoEdit(logId, index, () => this.showLogging(logId)),
        toHelp: () => this.showHelp(() => this.showLogging(logId)),
        toChat: (ctx) => this.showChat(logId, ctx),
        toMap: (aim, chatLine) => this.showMap(logId, () => this.showLogging(logId, chatLine), aim),
      }, line),
      'logging',
      () => this.showLogList(), // an entered partial QSO is in the journal, as with "‹ Logs"
    )
  }

  showChat(logId: string, ctx: ChatContext, draft?: ChatDraft): void {
    const back = (): void => this.showLogging(logId)
    this.show(new ChatScreen(this.platform, this.kst, this.air, logId, ctx, {
      back,
      toLog: (line) => this.showLogging(logId, line),
      toMap: (aim, now) => this.showMap(logId, () => this.showChat(logId, ctx, now), aim),
    }, draft), 'chat', back)
  }

  /** `aim`: the path to this station right away (the chat's aircraft hint). */
  showMap(logId: string, back: () => void, aim?: MapAim): void {
    this.show(new MapScreen(this.platform, logId, { back }, this.airClient, aim), 'map', back)
  }

  showEdiExport(logId: string): void {
    const back = (): void => this.showLogList()
    this.show(new EdiExportScreen(this.platform, logId, { back }), 'edi', back)
  }

  showHelp(back: () => void): void {
    this.show(new HelpScreen({ back, openManual: () => this.showManual(() => this.showHelp(back)) }), 'help', back)
  }

  showManual(back: () => void): void {
    this.show(new ManualScreen({ back }), 'manual', back)
  }

  showQsoList(logId: string): void {
    const back = (): void => this.showLogging(logId)
    const toList = (): void => this.showQsoList(logId)
    this.show(
      new QsoListScreen(this.platform, logId, {
        back,
        editQso: (index) => this.showQsoEdit(logId, index, toList),
        toMap: () => this.showMap(logId, toList),
        toStats: () => this.show(new StatsScreen(this.platform, logId, { back: toList }), 'stats', toList),
      }),
      'qsolist',
      back,
    )
  }

  /** `back` returns to wherever the edit was opened from (QSO list or logging). */
  showQsoEdit(logId: string, index: number, back: () => void): void {
    this.show(
      new QsoEditScreen(this.platform, logId, index, {
        done: back,
      }),
      'qsoedit',
      back, // like the edit's own Back: nothing saved
    )
  }
}
