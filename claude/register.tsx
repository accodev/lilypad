import type { EngineInterface, Register, RenderElement, RenderSurface } from 'claude-code'

type Checks = { ok: number; failed: number; pending: number; total: number }
type Item = {
  kind: 'pr' | 'issue'
  number: number
  repo: string
  title: string
  url: string
  // PR: OPEN | MERGED | CLOSED | DRAFT. Issue: OPEN | COMPLETED | NOT_PLANNED.
  state: string
  author: string
  // `opened 2 days ago`, `merged 3 hours ago`...
  when: string
  // When it was opened, ISO, and for a PR its head and base branch.
  created?: string
  // GitHub's updatedAt: a push, a review or a comment changes it.
  updated?: string
  head?: string
  base?: string
  additions?: number
  deletions?: number
  changedFiles?: number
  review?: string
  // GitHub's mergeStateStatus (CLEAN, UNSTABLE, BLOCKED...).
  mergeState?: string
  checks?: Checks
  // The failing checks, each with the page of its run.
  failing?: { name: string; url?: string }[]
  approvedBy?: string[]
  changesBy?: string[]
  // The users whose review is asked for and not given yet.
  requested?: string[]
  threads?: { path: string; line: number | null }[]
  files?: { path: string; additions: number; deletions: number }[]
  comments?: number
}
// `missing`: GitHub has no PR or issue with that number, so the text was no reference after all.
// `access`: GitHub could not be read at all (no gh, not signed in) or not this repo. The entry
// keeps its last answer, but draws a gray ? in its place.
type Entry = { item?: Item; error?: string; missing?: boolean; access?: Access; at: number; loading: boolean }
type Ref = { repo: string | null; number: number; label: string }

// A failed fetch tries again sooner than a good one: GitHub's 5xx pages pass in seconds.
const ERROR_TTL_MS = 10_000
// Checks, mergeability and review requests change within seconds of a push; a settled PR can wait
// minutes. Each fetch costs a request against the user's rate limit.
const FAST_MS = 10_000
const SLOW_MS = 300_000
// The viewer's own open PR that cannot merge yet waits on a review, a check or a conflict: the
// user wants to merge it the moment it can, so it skips the backoff. About 720 requests an hour
// for each repo holding one.
const MINE_MS = 5_000
// Below this many GraphQL points left in the hour, the 5 s tier gives way to the 10 s one and its
// backoff: other sessions and the user's own gh calls share the same 5000.
const QUOTA_FLOOR = 1000
// What GitHub's rateLimit field said on the last answer; resetAt in ms.
type Quota = { remaining: number; resetAt: number }
let quota: Quota | undefined
const quotaLow = (q: Quota | undefined, at: number) => !!q && q.remaining < QUOTA_FLOOR && at < q.resetAt
// Which PRs get the 5 s tier: the viewer's own, tracked in the band, while the quota holds. A
// reference that only shows in a reply keeps the old tiers.
type Mine = (i: Item) => boolean
function mineOf(who: string, list: Tracked[], q: Quota | undefined, at: number): Mine {
  if (!who || quotaLow(q, at)) return () => false
  const keys = new Set(list.map((t) => keyFor(t.repo, t.number)))
  return (i) => i.author === who && keys.has(keyFor(i.repo, i.number))
}
const mineNow = (at: number) => mineOf(viewer, tracked, quota, at)

// How long an answer holds. A merged PR stays merged, and a number GitHub does not know stays unknown.
function entryDelay(e: Pick<Entry, 'item' | 'error' | 'missing' | 'access'> | undefined, mine: Mine): number {
  if (!e) return 0
  // Installing gh, signing in or getting SSO access takes minutes: asking every 10 s would only spend CPU.
  if (e.access) return SLOW_MS
  if (e.error) return ERROR_TTL_MS
  if (e.missing) return Infinity
  const i = e.item
  if (!i) return 0
  if (i.kind === 'pr' && i.state === 'MERGED') return Infinity
  // A yellow ⇡ can merge already: only a PR that cannot merge yet is worth 5 s.
  if (i.kind === 'pr' && i.state === 'OPEN' && mine(i) && !['ready', 'unstable'].includes(mergeHint(i, i.author) ?? '')) return MINE_MS
  const open = i.kind === 'pr' && (i.state === 'OPEN' || i.state === 'DRAFT')
  // GitHub answers UNKNOWN while it works out mergeability; null means it has no answer to give.
  if (open && (!!i.checks?.pending || i.mergeState === 'UNKNOWN' || i.review === 'REVIEW_REQUIRED')) return FAST_MS
  return SLOW_MS
}
// One query asks for the whole repo, so the repo goes as often as its busiest PR needs.
const pollDelay = (entries: (Entry | undefined)[], mine: Mine) => Math.min(Infinity, ...entries.map((e) => entryDelay(e, mine)))

// When a repo was last asked and how long it waits. A PR waiting days for a review, an EXPECTED
// status or a WAITING check run looks busy for days: each answer that changes nothing doubles the
// wait, so such a repo drifts to the settled rate, and the first change brings it back to 10 s.
type Sched = { at: number; delay: number; print: string; errors: number }
const printOne = (e: Entry | undefined) => {
  const i = e?.item
  if (!i) return e?.missing ? 'missing' : '?'
  return [i.number, i.state, i.checks?.ok, i.checks?.failed, i.checks?.pending, i.checks?.total, i.mergeState, i.review, i.updated].join(':')
}
// A failed answer backs off too: 10 s, 20 s, 40 s... up to the settled rate.
function nextSched(prev: Sched | undefined, entries: Entry[], failed: boolean, at: number, mine: Mine): Sched {
  if (failed) {
    const errors = (prev?.errors ?? 0) + 1
    return { at, delay: Math.min(ERROR_TTL_MS * 2 ** (errors - 1), SLOW_MS), print: prev?.print ?? '', errors }
  }
  const base = pollDelay(entries, mine)
  const print = entries.map(printOne).join(' ')
  const same = base === FAST_MS && !!prev && !prev.errors && prev.print === print
  return { at, delay: same ? Math.min(prev.delay * 2, SLOW_MS) : base, print, errors: 0 }
}
const isDue = (s: Sched | undefined, now: number) => !s || now - s.at >= s.delay
// The numbers one ask of a reference sends. A known answer waits for its repo's turn, then the
// repo goes in one query: the number asked for and each live one whose own answer has aged, so a
// busy PR does not drag its settled neighbours along every 10 s.
// An entry with no answer that is not a failure (one first seen during a rate limit, or one gh
// cannot read yet) waits only on itself: its repo's schedule may never come round, as a merged PR
// makes it Infinity. A failure keeps its repo's backoff, or a timeout would be asked every 10 s.
const waiting = (e: Entry, s: Sched | undefined) => !e.item && !e.missing && !s?.errors
function toAsk(entries: [number, Entry][], number: number, force: boolean, s: Sched | undefined, at: number, mine: Mine): number[] {
  const hit = entries.find(([n]) => n === number)?.[1]
  if (hit?.loading) return []
  if (!hit || force) return [number]
  if (waiting(hit, s) ? at - hit.at < entryDelay(hit, mine) : entryDelay(hit, mine) === Infinity || !isDue(s, at)) return []
  // A render asks for its numbers every second: a known one still goes only when its own delay has passed.
  return entries.filter(([, e]) => !e.loading && entryDelay(e, mine) < Infinity && at - e.at >= entryDelay(e, mine)).map(([n]) => n)
}
// Each repo's schedule, by its lower-cased name: the band's timer and its draws both obey it.
const sched = new Map<string, Sched>()
// The cached answers of one repo, by number.
function repoEntries(repo: string): [number, Entry][] {
  const prefix = `${repo.toLowerCase()}#`
  return [...cache].filter(([k]) => k.startsWith(prefix)).map(([k, e]): [number, Entry] => [Number(k.slice(prefix.length)), e]).sort((a, b) => a[0] - b[0])
}
// How far $.clock runs from Date.now: about 0 in a session, far in a test's mock clock. The
// schedule, the cache's ages and the rate limit all read now(), so they share one clock.
let clockOffset = 0
// The clock's reading at the last sync, and Date.now then. Within a second of a sync now() reads
// that instant: a query's answer then dates from the tick that sent it, not a few real milliseconds
// later, so a delay that ends on a later tick is due on it every time and not only when the
// milliseconds happen to fall short.
let syncedClock = 0
let syncedReal = -Infinity
const now = () => {
  const real = Date.now()
  const d = real - syncedReal
  // d < 0: the wall clock stepped back since the sync.
  return d >= 0 && d < 1000 ? syncedClock : real + clockOffset
}
const syncClock = async ($: EngineInterface) => {
  try {
    const clock = await $.clock.now()
    syncedReal = Date.now()
    syncedClock = clock
    clockOffset = clock - syncedReal
  } catch {}
}

// The tracked repos whose turn has come, with the numbers to ask: merged and unknown numbers are left out.
function duePolls(refs: Tracked[], at: number, mine: Mine): { repo: string; numbers: number[] }[] {
  const lookup = (t: Tracked) => withAccess(cache.get(keyFor(t.repo, t.number)))
  const byRepo = new Map<string, Tracked[]>()
  for (const t of refs) byRepo.set(t.repo, [...(byRepo.get(t.repo) ?? []), t])
  const due: { repo: string; numbers: number[] }[] = []
  for (const [repo, list] of byRepo) {
    // Each number waits for its own delay too: a busy PR does not drag a settled one along.
    const live = list.filter((t) => {
      const e = lookup(t)
      return entryDelay(e, mine) < Infinity && !e?.loading && (!e || at - e.at >= entryDelay(e, mine))
    })
    const s = sched.get(repo.toLowerCase())
    if (!live.length || !(isDue(s, at) || live.some((t) => !lookup(t) || waiting(lookup(t)!, s)))) continue
    due.push({ repo, numbers: [...new Set(live.map((t) => t.number))] })
  }
  return due
}

// On a GitHub 5xx, gh prints the HTML error page on stdout and `HTTP 502` on stderr: name the
// failure from stderr and never show the page or the JSON parser's complaint about it.
function readGh<T>(stdout: string, stderr: string, code: number): { body: T } | { error: string } {
  try {
    return { body: JSON.parse(stdout || '{}') as T }
  } catch {
    return { error: `GitHub sent no data (${stderr.trim().split('\n')[0] || `gh exited ${code}`})` }
  }
}
const BATCH = 40
// `owner/repo#1234` or a GitHub pull or issue URL; a `#` after a word character, `[`, `#` or `/` is a heading, an anchor or a link label.
// The pattern also matches a bare `#1234`, which only /lilypad takes: in a reply it is as often a
// forum post, a step or another project's number as a PR of this folder's repo.
const REF = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)|(?<![\w[#/])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g
const C = { open: 'ansi256(2)', merged: 'ansi256(5)', closed: 'ansi256(1)', draft: 'ansi256(8)', warn: 'ansi256(3)', link: 'ansi256(4)', dim: 'ansi256(8)', code: 'ansi256(6)' }
const STATE_COLOR: Record<string, string> = { OPEN: C.open, DRAFT: C.draft, MERGED: C.merged, CLOSED: C.closed, COMPLETED: C.merged, NOT_PLANNED: C.draft }
const DOT = '⬤'
const cache = new Map<string, Entry>()
// The session folder's GitHub repo: undefined until asked, null when it has none.
let cwdRepo: string | null | undefined
const queue = new Map<string, Set<number>>()
let flushQueued = false
// The signed-in GitHub user: the band's groups and merge hints are about their PRs.
let viewer = ''

// The PRs and issues a click on a reference tracked, for the band above the prompt, in the mod's
// store (shared by every session). With `shareTracked` on, the sessions of one GitHub repo share a
// list, `tracked.repo.<owner/name>`, its worktrees and clones included; a folder outside git has
// `tracked.dir.<path>`. Off, each session keeps `tracked.<session id>`. `selected` is the focused chip.
type Tracked = { repo: string; number: number }
type SavedList = { at: number; items: Tracked[] }
let tracked: Tracked[] = []
let trackedLoaded = false
let listKey: string | null = null
let shareTracked = true
let listReadAt = 0
let selected: string | null = null
// Approving is seen by others on GitHub: the first press arms it, the second sends it.
let armed: string | null = null
// A saved list goes once no session has used it for this long.
const TRACKED_TTL_MS = 14 * 86_400_000
// Another session may change a shared list: the band reads it again this often.
const SHARED_READ_MS = 5_000

const isTracked = (t: unknown): t is Tracked => !!t && typeof (t as Tracked).repo === 'string' && typeof (t as Tracked).number === 'number'
const savedItems = (saved: unknown) => (Array.isArray((saved as SavedList | undefined)?.items) ? (saved as SavedList).items.filter(isTracked) : [])

async function trackedKey($: EngineInterface) {
  if (!shareTracked) return `tracked.${await $.session.id()}`
  const repo = await cwdRepoNow($)
  return repo ? `tracked.repo.${repo}` : `tracked.dir.${await $.session.cwd()}`
}

let trackedLoading: Promise<void> = Promise.resolve()
function loadTracked($: EngineInterface): Promise<void> {
  if (trackedLoaded) return trackedLoading
  trackedLoaded = true
  return (trackedLoading = (async () => {
    listKey = await trackedKey($)
    const earlier = savedItems(await $.store.get(listKey))
    listReadAt = Date.now()
    // A click before the list came back is kept, after what the list held before.
    const clicked = tracked.filter((t) => !earlier.some((e) => keyFor(e.repo, e.number) === keyFor(t.repo, t.number)))
    tracked = [...earlier, ...clicked]
    if (clicked.length) changeTracked($, (items) => [...items, ...clicked.filter((c) => !items.some((t) => keyFor(t.repo, t.number) === keyFor(c.repo, c.number)))])
    $.ui.invalidate('ui.render')
    // An idle session draws nothing, so its band would keep a list other sessions changed: read
    // the shared list on a timer too.
    if (shareTracked) $.clock.every(SHARED_READ_MS, () => { listReadAt = 0; rereadTracked($) })
    // want runs only when the band draws, and an idle session draws nothing: without a timer its
    // chips keep a stale answer, such as the UNKNOWN GitHub gives before it has worked out whether
    // a PR can merge. The timer ticks at the busiest rate and asks only the repos whose turn has come.
    try {
      // MINE_MS: the busiest tier. A tick that finds no repo due sends nothing.
      $.clock.every(MINE_MS, async () => {
        // Most sessions track nothing: no clock round trip every 5 s for them.
        if (!tracked.length && !(access && cwdRepo === null)) return
        await syncClock($)
        for (const d of duePolls(tracked, now(), mineNow(now()))) d.numbers.forEach((number) => want($, { repo: d.repo, number, label: '' }))
        // Bare references wait for the folder's repo, which gh could not name while it was missing.
        if (access && cwdRepo === null) void cwdRepoNow($)
      })
    } catch {}
    // Drop the lists idle past TRACKED_TTL_MS.
    for (const key of await $.store.keys()) {
      if (key.startsWith('tracked.') && key !== listKey) {
        const other = (await $.store.get(key)) as SavedList | undefined
        if (!other || typeof other.at !== 'number' || Date.now() - other.at > TRACKED_TTL_MS) await $.store.delete(key)
      }
    }
  })().catch(() => undefined))
}

// A shared list changes in other sessions too: read it again, at most every SHARED_READ_MS. The
// session may have moved to another folder since: then its list is the new folder's.
function rereadTracked($: EngineInterface) {
  if (!shareTracked || !listKey || Date.now() - listReadAt < SHARED_READ_MS) return
  listReadAt = Date.now()
  void (async () => {
    const key = await trackedKey($)
    const items = savedItems(await $.store.get(key))
    const same = items.length === tracked.length && items.every((t, i) => keyFor(t.repo, t.number) === keyFor(tracked[i]!.repo, tracked[i]!.number))
    if (same && key === listKey) return
    listKey = key
    tracked = items
    if (selected && !tracked.some((t) => keyFor(t.repo, t.number) === selected)) selected = null
    $.ui.invalidate('ui.render')
  })().catch(() => undefined)
}

// Applies one change to the list as the store holds it now, not to this session's copy: a copy
// another session changed since would otherwise be written back whole, undoing that change.
function changeTracked($: EngineInterface, change: (items: Tracked[]) => Tracked[]) {
  tracked = change(tracked)
  $.ui.invalidate('ui.render')
  const key = listKey
  if (!key) return // the list has not loaded yet: loadTracked merges this session's clicks in
  listReadAt = Date.now()
  // One write at a time: two changes that read the list before either wrote would drop the first.
  writing = writing.then(async () => {
    const items = change(savedItems(await $.store.get(key)))
    await $.store.set(key, { at: Date.now(), items } satisfies SavedList)
    if (key !== listKey) return
    tracked = items
    if (selected && !tracked.some((t) => keyFor(t.repo, t.number) === selected)) selected = null
    $.ui.invalidate('ui.render')
  }).catch(() => undefined)
}
let writing: Promise<void> = Promise.resolve()

function track($: EngineInterface, repo: string, number: number) {
  // A click can come before the band ever drew: the session's list loads here, the click merges in.
  void loadTracked($)
  const key = keyFor(repo, number)
  selected = key
  changeTracked($, (items) => (items.some((t) => keyFor(t.repo, t.number) === key) ? items : [...items, { repo, number }]))
}

function untrack($: EngineInterface, key: string) {
  if (selected === key) selected = null
  changeTracked($, (items) => items.filter((t) => keyFor(t.repo, t.number) !== key))
}

// Runs a gh command for an action and reports how it went in a toast.
// ---------- Copying a link as rich text ----------

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Bytes of `s` in UTF-8: CF_HTML's offsets count bytes, not characters.
function utf8Length(s: string) {
  let n = 0
  for (const ch of s) {
    const code = ch.codePointAt(0)!
    n += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return n
}

// The Windows clipboard's HTML format: a header of byte offsets around the fragment.
function cfHtml(fragment: string) {
  const pre = '<html><body><!--StartFragment-->'
  const post = '<!--EndFragment--></body></html>'
  const header = (a: number, b: number, c: number, d: number) =>
    `Version:0.9\r\nStartHTML:${String(a).padStart(10, '0')}\r\nEndHTML:${String(b).padStart(10, '0')}\r\nStartFragment:${String(c).padStart(10, '0')}\r\nEndFragment:${String(d).padStart(10, '0')}\r\n`
  const startHtml = utf8Length(header(0, 0, 0, 0))
  const startFragment = startHtml + utf8Length(pre)
  const endFragment = startFragment + utf8Length(fragment)
  const endHtml = endFragment + utf8Length(post)
  return header(startHtml, endHtml, startFragment, endFragment) + pre + fragment + post
}

// Windows PowerShell 5.1 puts both formats on the clipboard in one data object: HTML for chats such
// as Teams, plain text for everything else. It reads them as JSON on stdin, so no quoting reaches a shell.
const CLIPBOARD_PS =
  "[Console]::InputEncoding=[Text.Encoding]::UTF8; $in=[Console]::In.ReadToEnd() | ConvertFrom-Json; " +
  'Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.DataObject; ' +
  "$d.SetData('HTML Format', $in.html); $d.SetData('UnicodeText', $in.text); " +
  '[System.Windows.Forms.Clipboard]::SetDataObject($d, $true)'

// The title as the link, then `acme/shop#58`: what a chat shows when it takes rich text. The plain
// text names no repo on its first line, since the URL on the second names it.
async function copyLink($: EngineInterface, item: Item, surface: RenderSurface) {
  const label = `${item.repo}#${item.number}`
  const html = `<a href="${escapeHtml(item.url)}">${escapeHtml(item.title)}</a> ${escapeHtml(label)}`
  const text = `${item.title} (#${item.number})\n${item.url}`
  try {
    const out = await $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', CLIPBOARD_PS], {
      stdin: JSON.stringify({ html: cfHtml(html), text }), timeoutMs: 15_000,
    })
    if (out.exitCode === 0) return $.ui.toast(`copied ${label} as a link`)
  } catch {
    // No Windows PowerShell here: the plain text below still gets the link across.
  }
  await $.ui.copy({ text, surface }).catch(() => undefined)
  $.ui.toast(`copied ${label} as plain text`)
}

async function act($: EngineInterface, argv: string[], done: string) {
  try {
    const out = await $.process.run(argv, { timeoutMs: 60_000 })
    $.ui.toast(out.exitCode === 0 ? done : `${argv.slice(0, 3).join(' ')} failed: ${out.stderr.trim().split('\n')[0] || `exit ${out.exitCode}`}`)
  } catch (err) {
    $.ui.toast(`${argv.slice(0, 3).join(' ')} failed: ${String(err)}`)
  }
}

const keyFor = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`
const repoOf = (r: Ref) => r.repo ?? cwdRepo
const entryOf = (r: Ref) => {
  const repo = repoOf(r)
  return withAccess(repo ? cache.get(keyFor(repo, r.number)) : undefined)
}

// ---------- Access ----------

// Why GitHub cannot be read. no-gh and signed-out hold for every repo; no-repo for one.
type Access = 'no-gh' | 'signed-out' | 'no-repo'
const globalAccess = (a: Access | undefined): a is 'no-gh' | 'signed-out' => a === 'no-gh' || a === 'signed-out'
// No gh, or not signed in: every chip draws a gray ? until a query gets through.
let access: 'no-gh' | 'signed-out' | undefined
// When asking for the folder's repo last failed for that reason: it is asked again after SLOW_MS.
let repoFailedAt = 0
function withAccess(e: Entry | undefined): Entry | undefined {
  return access ? { at: 0, loading: false, ...e, access } : e
}
function setAccess($: EngineInterface, a: typeof access) {
  if (a === access) return
  access = a
  if (!a) {
    // A bare #123 needs the folder's repo, which gh could not name before.
    if (cwdRepo === null && repoFailedAt) { cwdRepo = undefined; cwdRepoAsking = null; repoFailedAt = 0 }
    // Other repos failed for the same reason: they are due again now, not in 5 minutes.
    for (const [k, e] of cache) {
      if (!globalAccess(e.access)) continue
      cache.set(k, { ...e, access: undefined })
      sched.delete(k.slice(0, k.lastIndexOf('#')))
    }
  }
  $.ui.invalidate('ui.render')
}

// What a gh run, or a direct answer in gh's shape, says about access. Observed with gh 2.x:
// - gh missing: the spawn fails with ENOENT; a shell says `command not found`, 127.
// - signed out: `gh auth token` exits 1 with `no oauth token found for github.com`; `gh api` exits 4
//   with `To get started with GitHub CLI, please run:  gh auth login`.
// - repo unreadable: GraphQL `NOT_FOUND` on `repository` itself (a number inside it is only missing),
//   or an error naming SAML or SSO enforcement.
function classifyAccess(out: { stdout: string; stderr: string; exitCode: number }): Access | undefined {
  if (out.exitCode !== 0) {
    if (out.exitCode === 127 || /ENOENT|command not found|is not recognized as|No such file or directory/i.test(out.stderr)) return 'no-gh'
    if (out.exitCode === 4 || /gh auth login|no oauth token/i.test(out.stderr)) return 'signed-out'
  }
  try {
    const body = JSON.parse(out.stdout || '{}') as { errors?: { type?: string; path?: unknown[]; message?: string }[] }
    for (const e of body.errors ?? []) {
      if (e.type === 'NOT_FOUND' && e.path?.length === 1 && e.path[0] === 'repository') return 'no-repo'
      if (/SAML|\bSSO\b/.test(e.message ?? '')) return 'no-repo'
    }
  } catch {}
  return undefined
}

// ---------- Finding references ----------

const maskCode = (text: string) => text.replace(/```[\s\S]*?```|`[^`\n]*`/g, (m) => ' '.repeat(m.length))

type Piece = { text: string } | { ref: Ref }

// Splits inline text into plain runs and references; code spans keep their `#123` as written.
// `bare`: also a `#1234` that names no repo, for what the user typed to /lilypad.
function pieces(text: string, bare = false): Piece[] {
  const out: Piece[] = []
  let at = 0
  for (const m of maskCode(text).matchAll(REF)) {
    if (m[1] === undefined && m[3] === undefined && !bare) continue
    if (m.index! > at) out.push({ text: text.slice(at, m.index) })
    const isUrl = m[1] !== undefined
    const number = Number(m[2] ?? m[4])
    const repo = m[1] ?? m[3] ?? null
    out.push({ ref: { repo, number, label: isUrl || repo ? `${repo}#${number}` : `#${number}` } })
    at = m.index! + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

const refsIn = (text: string, bare = false) => pieces(text, bare).flatMap((p) => ('ref' in p ? [p.ref] : []))

// ---------- Loading from GitHub ----------

let cwdRepoAsking: Promise<string | null> | null = null
// The folder cwdRepo answers for.
let cwdRepoDir: string | undefined

function askCwdRepo($: EngineInterface) {
  void cwdRepoNow($)
}

// The session folder's GitHub repo, asked of gh once per folder. /cd, a worktree or the host can
// move a session to another folder, and with it to another repo and tracked list.
async function cwdRepoNow($: EngineInterface): Promise<string | null> {
  // No folder to read (a host without it): gh runs in the session's own, as before.
  const dir = await $.session.cwd().catch(() => '')
  if (dir === cwdRepoDir && cwdRepo === null && access && now() - repoFailedAt >= SLOW_MS) cwdRepoAsking = null
  else if (dir === cwdRepoDir && cwdRepo !== undefined) return cwdRepo
  if (dir === cwdRepoDir && cwdRepoAsking) return cwdRepoAsking
  cwdRepoDir = dir
  cwdRepo = undefined
  const asking = $.process.run(['gh', 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { ...(dir ? { cwd: dir } : {}), timeoutMs: 15_000 })
    .then((out) => {
      const a = classifyAccess({ stdout: out.stdout, stderr: out.stderr, exitCode: out.exitCode ?? -1 })
      if (globalAccess(a)) { repoFailedAt = now(); setAccess($, a) }
      return out.exitCode === 0 && out.stdout.trim() ? out.stdout.trim() : null
    })
    .catch((err) => {
      const a = classifyAccess({ stdout: '', stderr: String(err), exitCode: -1 })
      if (globalAccess(a)) { repoFailedAt = now(); setAccess($, a) }
      return null
    })
    .then((repo) => {
      if (cwdRepoDir === dir) cwdRepo = repo
      $.ui.invalidate('ui.render')
      return repo
    })
  cwdRepoAsking = asking
  return asking
}

function want($: EngineInterface, ref: Ref, force = false) {
  const repo = repoOf(ref)
  if (repo === undefined) return askCwdRepo($)
  if (repo === null) return
  const key = keyFor(repo, ref.number)
  const hit = cache.get(key)
  if (hit?.loading) return
  const at = now()
  if (at < parkedUntil) {
    if (!hit) cache.set(key, { at, loading: false, error: rateMessage(parkedUntil) })
    return
  }
  // A known answer waits for its repo's turn, and then the whole repo goes in one query: a render
  // runs want for every reference it holds, and the timer redraws every message.
  const numbers = toAsk(repoEntries(repo), ref.number, force, sched.get(repo.toLowerCase()), at, mineNow(at))
  if (!numbers.length) return
  for (const n of numbers) cache.set(keyFor(repo, n), { ...cache.get(keyFor(repo, n)), at, loading: true })
  const queued = queue.get(repo) ?? new Set<number>()
  numbers.forEach((n) => queued.add(n))
  queue.set(repo, queued)
  if (!flushQueued) {
    flushQueued = true
    // One render asks for every reference it holds: send them as one query per repo.
    void Promise.resolve().then(() => flush($))
  }
}

const FIELDS = `
  __typename
  ... on PullRequest { number title url state isDraft author { login } additions deletions changedFiles reviewDecision mergeStateStatus createdAt updatedAt mergedAt closedAt headRefName baseRefName
    statusCheckRollup { contexts(first: 100) { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
      nodes { __typename ... on CheckRun { name conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } }
    latestReviews(first: 20) { nodes { state author { login } } }
    reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
    reviewThreads(first: 100) { nodes { isResolved path line } }
    files(first: 4) { nodes { path additions deletions } } }
  ... on Issue { number title url state stateReason author { login } comments { totalCount } createdAt updatedAt closedAt }`

async function flush($: EngineInterface) {
  flushQueued = false
  const jobs = [...queue].flatMap(([repo, numbers]) => {
    const all = [...numbers]
    const chunks: number[][] = []
    for (let i = 0; i < all.length; i += BATCH) chunks.push(all.slice(i, i + BATCH))
    return chunks.map((chunk) => ({ repo, chunk }))
  })
  queue.clear()
  await syncClock($)
  const start = now()
  const clean = await Promise.all(jobs.map(({ repo, chunk }) => fetchChunk($, repo, chunk, start)))
  for (const repo of new Set(jobs.map((j) => j.repo))) {
    const failed = jobs.some((j, i) => j.repo === repo && !clean[i])
    sched.set(repo.toLowerCase(), nextSched(sched.get(repo.toLowerCase()), repoEntries(repo).map(([, e]) => e), failed, start, mineNow(start)))
  }
  $.ui.invalidate('ui.render')
}

// The token from gh, kept in memory only: never in the store, a log, an error or a toast. null:
// none, so queries go through gh until it is asked again.
let token: Promise<string | null> | undefined
let tokenAt = 0
let noToken = false
// A token GitHub refused twice: gh answers until then.
let directOffUntil = 0
// GitHub's rate limit holds every request, through HTTP or gh, until then.
let parkedUntil = 0
let parks = 0
const GRAPHQL_URL = 'https://api.github.com/graphql'
// A token gh could not give, or one GitHub refuses again after a re-read, is asked for again after this.
const TOKEN_RETRY_MS = 300_000
// GitHub asks for at least a minute after a secondary limit that names no time.
const LIMIT_MS = 60_000
// gh's token for github.com: GH_HOST or a GitHub Enterprise default host would hand over another
// host's token, and this one goes to api.github.com.
const TOKEN_ARGV = ['gh', 'auth', 'token', '--hostname', 'github.com']
const readToken = ($: EngineInterface) => {
  tokenAt = now()
  token = $.process.run(TOKEN_ARGV, { timeoutMs: 15_000 })
    .then((o) => (o.exitCode === 0 && o.stdout.trim() ? o.stdout.trim() : null), () => null)
    .then((t) => ((noToken = !t), t))
  return token
}
// A timeout or a locked keyring at startup should not pin the session to gh.
const currentToken = ($: EngineInterface) => (!token || (noToken && now() - tokenAt >= TOKEN_RETRY_MS) ? readToken($) : token)
// Repos that got a 401 on the same token share one re-read.
const reread = ($: EngineInterface, used: Promise<string | null>) => (token === used ? readToken($) : token!)

// The longest GitHub asks to wait: its primary limit resets every hour.
const MAX_PARK_MS = 3_600_000
const rateMessage = (until: number) => `GitHub rate limit: retrying at ${new Date(until).toTimeString().slice(0, 5)}`
// GitHub's rate limits: the primary one answers 200 with a RATE_LIMITED error, a secondary one 403
// or 429. `blocked`: the answer holds no data. `until`: when GitHub says to ask again, if it says.
function rateLimit(status: number, headers: Record<string, string>, stdout: string, stderr: string, at: number): { blocked: boolean; until?: number } | undefined {
  let typed = false
  try { typed = ((JSON.parse(stdout) as { errors?: { type?: string }[] }).errors ?? []).some((e) => e?.type === 'RATE_LIMITED') } catch {}
  const empty = headers['x-ratelimit-remaining'] === '0'
  const blocked = typed || status === 429 || (status === 403 && (headers['retry-after'] !== undefined || empty || /rate limit/i.test(stdout))) || (status !== 200 && /rate limit/i.test(stderr))
  if (!blocked && !empty) return undefined
  const retry = Number(headers['retry-after'])
  const reset = Number(headers['x-ratelimit-reset']) * 1000
  const until = retry > 0 ? at + retry * 1000 : reset > at ? reset : undefined
  // A wrong clock or a bad header should not park the session for days.
  return { blocked, until: until === undefined ? undefined : Math.min(until, at + MAX_PARK_MS) }
}

type Out = { stdout: string; stderr: string; exitCode: number; limited?: number }
type Answer = { status: number; headers: Record<string, string>; out: Out }
// A gh spawn costs about 40 ms of CPU per poll; $.http keeps the connection to GitHub and costs a
// fraction. gh stays the fallback: an older build without $.http, no token, or one GitHub refuses.
// Answers come back in gh's shape (body on stdout, status on stderr) so one reader handles both.
async function graphql($: EngineInterface, query: string): Promise<Out> {
  if (now() < parkedUntil) return { stdout: '', stderr: rateMessage(parkedUntil), exitCode: 1, limited: parkedUntil }
  // The query goes in on stdin: about 900 characters a PR, so a batch of 40 (36,000) passes
  // Windows' 32,767-character command line, and gh would not start.
  const viaGh = async (): Promise<Answer> => {
    const out = await $.process.run(['gh', 'api', 'graphql', '--input', '-'], { stdin: JSON.stringify({ query }), timeoutMs: 20_000 })
    const exitCode = out.exitCode ?? -1
    return { status: exitCode === 0 ? 200 : 0, headers: {}, out: { stdout: out.stdout, stderr: out.stderr, exitCode } }
  }
  const direct = async (t: string): Promise<Answer> => {
    // Not followed: a redirect would carry the token to another place.
    const res = await $.http.fetch(GRAPHQL_URL, {
      method: 'POST', timeoutMs: 20_000, body: JSON.stringify({ query }), redirect: 'manual',
      headers: { Authorization: `bearer ${t}`, 'User-Agent': 'lilypad', 'Content-Type': 'application/json' },
    })
    if (res.status >= 300 && res.status < 400) throw new Error(`HTTP ${res.status}`)
    let why = ''
    try { why = String((JSON.parse(res.text) as { message?: string }).message ?? '') } catch {}
    const stderr = res.ok ? (res.text.trim() ? '' : `HTTP ${res.status}`) : `HTTP ${res.status}${why ? `: ${why}` : ''}`
    return { status: res.status, headers: res.headers ?? {}, out: { stdout: res.text, stderr, exitCode: res.ok ? 0 : 1 } }
  }
  const send = async (): Promise<Answer> => {
    if (now() < directOffUntil) return viaGh()
    const used = currentToken($)
    const t = await used
    if (!t) return viaGh()
    try {
      const r = await direct(t)
      if (r.status !== 401) return r
      // A token refreshed or revoked since: gh has the current one.
      const next = await reread($, used)
      const again = next && next !== t ? await direct(next) : undefined
      if (again && again.status !== 401) return again
      directOffUntil = now() + TOKEN_RETRY_MS
      return viaGh()
    } catch (err) {
      // A missing $ call throws a TypeError on a build without $.http. It also stands for a fetch
      // that failed for a while, so it turns HTTP off only as long as a refused token does.
      if (err instanceof TypeError) directOffUntil = now() + TOKEN_RETRY_MS
      return viaGh()
    }
  }
  const r = await send()
  const limit = rateLimit(r.status, r.headers, r.out.stdout, r.out.stderr, now())
  if (!limit) {
    parks = 0
    return r.out
  }
  parkedUntil = limit.until ?? now() + Math.min(LIMIT_MS * 2 ** parks++, SLOW_MS)
  return limit.blocked ? { stdout: '', stderr: rateMessage(parkedUntil), exitCode: 1, limited: parkedUntil } : { ...r.out, limited: parkedUntil }
}

type GqlError = { message: string; type?: string; path?: (string | number)[] }
// Whether every number got an answer: a failure backs the repo off.
// `at`: when the query went, the time the repo's schedule counts from too, so a number of the
// busiest delay is due on the same turn as its repo.
async function fetchChunk($: EngineInterface, repo: string, numbers: number[], at: number): Promise<boolean> {
  const [owner, name] = repo.split('/')
  const query = `query { viewer { login } rateLimit { remaining resetAt } repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${numbers.map((n) => `n${n}: issueOrPullRequest(number: ${n}) { ${FIELDS} }`).join('\n')} } }`
  // A failure keeps the last good answer on the chip and the card, and only marks it for a retry.
  const failOne = (n: number, error: string) => cache.set(keyFor(repo, n), { ...cache.get(keyFor(repo, n)), at, loading: false, error })
  const fail = (error: string) => (numbers.forEach((n) => failOne(n, error)), false)
  // Not a failure to back off from: the entries' own delay holds the repo at 5 minutes.
  const denied = (a: Access) => {
    if (globalAccess(a)) setAccess($, a)
    for (const n of numbers) cache.set(keyFor(repo, n), { ...cache.get(keyFor(repo, n)), at, loading: false, error: undefined, access: a })
    return true
  }
  try {
    const out = await graphql($, query)
    // A rate-limit park is GitHub asking for patience, not a setup step: it keeps its own message.
    const a = out.limited ? undefined : classifyAccess(out)
    if (a) return denied(a)
    if (out.limited && out.exitCode !== 0) return fail(out.stderr)
    const read = readGh<{ data?: { viewer?: { login: string } | null; rateLimit?: { remaining: number; resetAt: string } | null; repository?: Record<string, Raw | null> | null }; errors?: GqlError[] }>(out.stdout, out.stderr, out.exitCode)
    if ('error' in read) return fail(read.error)
    const body = read.body
    viewer = body.data?.viewer?.login ?? viewer
    const rl = body.data?.rateLimit
    if (rl) quota = { remaining: rl.remaining, resetAt: Date.parse(rl.resetAt) }
    const found = body.data?.repository
    const errors = body.errors ?? []
    if (found) setAccess($, undefined)
    if (!found) return fail(errors[0]?.message ?? `GitHub sent no data (${out.stderr.trim().split('\n')[0] || `gh exited ${out.exitCode}`})`)
    // Only a NOT_FOUND on a number's own alias makes it no reference: a null from a timeout on a
    // large statusCheckRollup, or SAML, is a failure to retry.
    const notFound = new Set(errors.filter((e) => e.type === 'NOT_FOUND').map((e) => e.path?.[1]))
    let clean = true
    for (const n of numbers) {
      const raw = found[`n${n}`]
      if (raw) cache.set(keyFor(repo, n), { at, loading: false, item: toItem(repo, raw) })
      else if (notFound.has(`n${n}`)) cache.set(keyFor(repo, n), { at, loading: false, missing: true })
      else {
        clean = false
        failOne(n, errors.find((e) => e.path?.[1] === `n${n}`)?.message ?? errors[0]?.message ?? `GitHub sent no data for #${n}`)
      }
    }
    return clean
  } catch (err) {
    // An older build's $.process.run may throw where gh cannot start.
    const a = classifyAccess({ stdout: '', stderr: String(err), exitCode: -1 })
    if (a) return denied(a)
    return fail(String(err))
  }
}

type Count = { state: string; count: number }
type Raw = {
  __typename: 'PullRequest' | 'Issue'
  number: number; title: string; url: string; state: string; isDraft?: boolean; stateReason?: string | null
  author?: { login: string } | null; additions?: number; deletions?: number; changedFiles?: number; reviewDecision?: string | null; mergeStateStatus?: string | null
  createdAt?: string; updatedAt?: string; mergedAt?: string | null; closedAt?: string | null; headRefName?: string | null; baseRefName?: string | null
  statusCheckRollup?: {
    contexts: {
      totalCount: number; checkRunCountsByState?: Count[]; statusContextCountsByState?: Count[]
      nodes?: { __typename: string; name?: string; conclusion?: string | null; detailsUrl?: string | null; context?: string; state?: string; targetUrl?: string | null }[]
    }
  } | null
  latestReviews?: { nodes: { state: string; author?: { login: string } | null }[] }
  reviewRequests?: { nodes: { requestedReviewer?: { login?: string } | null }[] }
  reviewThreads?: { nodes: { isResolved: boolean; path: string; line: number | null }[] }
  files?: { nodes: { path: string; additions: number; deletions: number }[] }
  comments?: { totalCount: number }
}

const OK = ['SUCCESS', 'NEUTRAL', 'SKIPPED']
const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']

function ago(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return ''
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
  const [n, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day']
  return n === 0 ? 'just now' : `${n} ${unit}${n === 1 ? '' : 's'} ago`
}

function toItem(repo: string, raw: Raw): Item {
  const author = raw.author?.login ?? 'ghost'
  if (raw.__typename === 'Issue') {
    const state = raw.state === 'OPEN' ? 'OPEN' : raw.stateReason === 'NOT_PLANNED' ? 'NOT_PLANNED' : 'COMPLETED'
    const when = state === 'OPEN' ? `opened ${ago(raw.createdAt)}` : `closed ${ago(raw.closedAt)}`
    return { kind: 'issue', number: raw.number, repo, title: raw.title, url: raw.url, state, author, when, created: raw.createdAt, updated: raw.updatedAt, comments: raw.comments?.totalCount ?? 0 }
  }
  const contexts = raw.statusCheckRollup?.contexts
  const counts = [...(contexts?.checkRunCountsByState ?? []), ...(contexts?.statusContextCountsByState ?? [])]
  const sum = (states: string[]) => counts.filter((c) => states.includes(c.state)).reduce((a, c) => a + c.count, 0)
  const total = contexts?.totalCount ?? 0
  const ok = sum(OK)
  const failed = sum(FAILED)
  const failing = (contexts?.nodes ?? []).filter((c) => FAILED.includes(c.conclusion ?? c.state ?? '')).map((c) => ({ name: c.name ?? c.context ?? '?', url: c.detailsUrl ?? c.targetUrl ?? undefined }))
  const reviews = raw.latestReviews?.nodes ?? []
  const by = (s: string) => reviews.filter((r) => r.state === s).map((r) => r.author?.login ?? 'ghost')
  const state = raw.state === 'OPEN' && raw.isDraft ? 'DRAFT' : raw.state
  const when = state === 'MERGED' ? `merged ${ago(raw.mergedAt)}` : state === 'CLOSED' ? `closed ${ago(raw.closedAt)}` : `opened ${ago(raw.createdAt)}`
  return {
    kind: 'pr', number: raw.number, repo, title: raw.title, url: raw.url, state, author, when,
    created: raw.createdAt, updated: raw.updatedAt, head: raw.headRefName ?? undefined, base: raw.baseRefName ?? undefined,
    additions: raw.additions, deletions: raw.deletions, changedFiles: raw.changedFiles,
    review: raw.reviewDecision ?? undefined, mergeState: raw.mergeStateStatus ?? undefined, checks: { ok, failed, pending: Math.max(0, total - ok - failed), total }, failing,
    approvedBy: by('APPROVED'), changesBy: by('CHANGES_REQUESTED'),
    requested: (raw.reviewRequests?.nodes ?? []).flatMap((r) => r.requestedReviewer?.login ?? []),
    threads: (raw.reviewThreads?.nodes ?? []).filter((t) => !t.isResolved).map((t) => ({ path: t.path, line: t.line })),
    files: raw.files?.nodes ?? [],
  }
}

const color = (item: Item) => STATE_COLOR[item.state] ?? C.dim

// `2d`, `5h`, `20m`: how long ago, for a chip.
function age(iso?: string, now = Date.now()) {
  if (!iso) return ''
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
  return minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`
}

// The band's group: 0 needs you (your review is asked for, or your PR fails its checks or got
// changes requested), 1 waiting (open, or not loaded yet), 2 done (merged or closed).
function groupOf(item?: Item) {
  if (!item) return 1
  if (item.state !== 'OPEN' && item.state !== 'DRAFT') return 2
  if (!viewer) return 1
  if (item.requested?.includes(viewer)) return 0
  if (item.author === viewer && (item.checks?.failed || item.review === 'CHANGES_REQUESTED')) return 0
  return 1
}
// The user merges their own PRs, so the hint is for those only. GitHub lets UNSTABLE merge too:
// its failing checks are not required, so it gets the hint in warn. A merged PR gets none: its
// dot already says merged. DIRTY: the branch conflicts with its base, so it cannot merge until
// the user resolves it.
function mergeHint(item: Item, who: string): 'ready' | 'unstable' | 'conflicts' | undefined {
  if (item.kind !== 'pr' || !who || item.author !== who) return undefined
  if (item.state !== 'OPEN') return undefined
  if (item.mergeState === 'CLEAN' || item.mergeState === 'HAS_HOOKS') return 'ready'
  if (item.mergeState === 'DIRTY') return 'conflicts'
  return item.mergeState === 'UNSTABLE' ? 'unstable' : undefined
}
const HINT_COLOR = { ready: C.open, unstable: C.warn, conflicts: C.closed }
const HINT_MARK = { ready: ' ⇡', unstable: ' ⇡', conflicts: ' ⇞' }

// ---------- /lilypad ----------

// References in this session's replies, by label, newest last: a bare /lilypad track lists them.
const seen = new Map<string, Ref>()
// A message draws again on every change, and an older one redrawn would jump to the front: each
// message counts once, at its first draw, as Pi counts a reply when it ends.
const remembered = new Set<string>()
function remember(id: string, refs: Ref[]) {
  if (remembered.has(id)) return
  remembered.add(id)
  for (const r of refs) {
    const k = r.repo ? `${r.repo}#${r.number}` : `#${r.number}`
    seen.delete(k)
    seen.set(k, { repo: r.repo, number: r.number, label: k })
  }
}

// What /lilypad track and untrack take: a reference as the transcript reads it, or a bare number.
function parseRef(arg: string): Ref | null {
  const r = refsIn(arg.trim(), true)[0]
  if (r) return r.number > 0 ? r : null
  // GitHub numbers start at 1.
  const n = /^#?0*([1-9]\d*)$/.exec(arg.trim())
  return n ? { repo: null, number: Number(n[1]), label: `#${n[1]}` } : null
}

// The command's output is text, not elements. SGR 30-37 and 90 are the 16 palette slots the
// ansi256(n < 16) rule protects, so a terminal theme recolors them.
const SGR = { open: 32, merged: 35, closed: 31, draft: 90, warn: 33, dim: 90 } as const
type Tone = keyof typeof SGR
const paint = (tone: Tone, text: string) => `\x1b[${SGR[tone]}m${text}\x1b[39m`

// ---- shared help: begin ----
// The text between these markers is the same in pi/prs.ts and claude/register.tsx, which cannot
// import: pi/tests.ts checks that the two copies match.
// What lilypad knows about GitHub, for the help's last line. `signedIn`: some query got an answer.
// `failing`: why the last queries got none, when that is not access or a rate limit.
type GithubState = { access?: 'no-gh' | 'signed-out'; limitedUntil?: number; signedIn: boolean; failing?: string; repos: number; nextMs?: number }

// The widest help line: Claude Code's `  ⎿  ` gutter takes 5 of an 80-column terminal, Pi's 1.
const HELP_WIDTH = 75
const cutTo = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s)

function githubLine(g: GithubState): string {
  if (g.access === 'no-gh') return 'gh not installed: https://cli.github.com, then gh auth login'
  if (g.access === 'signed-out') return 'signed out: run gh auth login'
  if (g.limitedUntil) return `rate limited: retrying at ${new Date(g.limitedUntil).toTimeString().slice(0, 5)}`
  if (!g.signedIn) return g.failing ? cutTo(`no answer from GitHub yet: ${g.failing.split('\n')[0]}`, HELP_WIDTH - 12) : 'not checked yet'
  // An overdue check waits for the band's timer: no time to promise then.
  const next = g.nextMs === undefined || g.nextMs <= 0 ? '' : ` · next check in ${Math.ceil(g.nextMs / 1000)} s`
  return `signed in · ${g.repos} repo${g.repos === 1 ? '' : 's'}${next}`
}

// The /lilypad help, the same text in both agents with each host's own keys. Every line fits
// HELP_WIDTH, so the transcript never wraps one in the middle of a column.
// `named`: false where the host already prints the plugin's name before a command's output.
function helpLines(host: 'claude' | 'pi', version: string | undefined, g: GithubState, color = true, named = true): string[] {
  const p = (tone: Tone, s: string) => (color ? paint(tone, s) : s)
  const row = (name: string, text: string) => `${name.padEnd(12)}${text}`
  const claude = host === 'claude'
  return [
    [named ? 'lilypad' : '', version ?? ''].filter(Boolean).join(' ').concat(named || version ? ' · ' : '', 'your PRs above the prompt'),
    '',
    row('track', '/lilypad track owner/repo#1234 or a link · untrack the same'),
    row('', 'or click a pullywog chip in a reply'),
    ...(claude ? [] : [row('', "/lilypad track alone: pick one of this session's references")]),
    row('band', `${claude ? 'ctrl+x tab' : 'alt+a'}: focus · ↑ ↓ pick · esc back`),
    row('', 'a approve (twice) · r request changes · f re-run failed'),
    row('', "o open · c copy link · x remove · a and r: others' PRs"),
    row('fold', claude ? '[-] above the band, or ctrl+x ctrl+a' : 'click [-] or [+] at the end of the top line'),
    row('marks', `${p('open', '⬤')} open · ${p('draft', '⬤')} draft · ${p('merged', '⬤')} merged · ${p('closed', '⬤')} closed · ${p('dim', '○')} loading`),
    row('', `${p('dim', '×')} failed · ${p('dim', '?')} gh not set up`),
    row('', `${p('open', '⇡')} green: ready to merge · ${p('warn', '⇡')} yellow: optional checks fail`),
    row('', `${p('closed', '⇞')} red: merge conflicts · all three on your own open PRs only`),
    row('github', githubLine(g)),
  ]
}

// `/lilypad <sub> <rest>`: the one command both agents register.
type Sub = { sub: 'help' | 'track' | 'untrack'; rest: string } | { sub: 'unknown'; word: string }
const SUBS = ['help', 'track', 'untrack'] as const
const USAGE = '/lilypad help | track [#1234] | untrack #1234'
function parseCommand(args: string): Sub {
  const [word = '', ...rest] = args.trim().split(/\s+/)
  const sub = word.toLowerCase()
  if (!sub) return { sub: 'help', rest: '' }
  return (SUBS as readonly string[]).includes(sub) ? { sub: sub as 'help' | 'track' | 'untrack', rest: rest.join(' ') } : { sub: 'unknown', word }
}
// One line: the help would push the mistake off a short screen.
const unknownLine = (word: string) => `unknown: ${cutTo(word, 12)} · ${USAGE}`
// ---- shared help: end ----

async function pluginVersion($: EngineInterface): Promise<string | undefined> {
  try {
    const raw = await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)
    return String((JSON.parse(String(raw)) as { version?: unknown }).version ?? '') || undefined
  } catch {
    return undefined
  }
}

function githubState(): GithubState {
  const repos = [...new Set(tracked.map((t) => t.repo.toLowerCase()))]
  const at = now()
  const due = [...new Set(tracked.map((t) => t.repo.toLowerCase()))].flatMap((r) => {
    const s = sched.get(r)
    return s && s.delay < Infinity ? [s.at + s.delay - at] : []
  })
  const failed = [...cache.values()].filter((e) => e.error && !e.access).sort((a, b) => b.at - a.at)[0]
  return { access, limitedUntil: parkedUntil > at ? parkedUntil : undefined, signedIn: !!viewer, failing: failed?.error, repos: repos.length, nextMs: due.length ? Math.max(0, Math.min(...due)) : undefined }
}

const LIST_MAX = 20

async function trackCommand($: EngineInterface, args: string): Promise<string> {
  const arg = args.trim()
  if (!arg) {
    // The newest LIST_MAX, each on one line: a long session would scroll the command away.
    const refs = [...seen.values()].reverse().slice(0, LIST_MAX)
    if (!refs.length) return 'no PR references in this session yet: /lilypad track #1234'
    // Claude Code puts `lilypad: ` before the first line: it stays short.
    return ['newest first, /lilypad track one:', ...refs.map((r) => {
      const title = entryOf(r)?.item?.title
      return cutTo(`  ${r.label}${title ? `  ${title}` : ''}`, HELP_WIDTH)
    })].join('\n')
  }
  const ref = parseRef(arg)
  if (!ref) return `${arg} is no PR reference`
  const repo = ref.repo ?? (await cwdRepoNow($))
  if (!repo) return `${ref.label} names no repo, and this folder has none`
  // Before the band ever drew nothing has loaded the list: a change before it loads would never be saved.
  await loadTracked($)
  track($, repo, ref.number)
  want($, { repo, number: ref.number, label: '' })
  return `tracking ${repo}#${ref.number}`
}

async function untrackCommand($: EngineInterface, args: string): Promise<string> {
  const ref = parseRef(args)
  const repo = ref ? ref.repo ?? (await cwdRepoNow($)) : null
  if (!ref || !repo) return '/lilypad untrack owner/repo#1234'
  await loadTracked($)
  untrack($, keyFor(repo, ref.number))
  return `stopped tracking ${repo}#${ref.number}`
}

// ---------- Drawing ----------

// What pullywog writes when a plain click lands on one of its chips. Its contract declares the
// value; types/pullywog.d.ts keeps a copy for type checking only, since lilypad loads without it.
const PULLYWOG_TRACK = { plugin: 'pullywog', key: 'track' } as const
const isClick = (v: unknown): v is Tracked => isTracked(v) && /^[\w.-]+\/[\w.-]+$/.test(v.repo) && Number.isInteger(v.number) && v.number > 0

export const register: Register = (on, options) => {
  const perRow = Math.max(1, Math.min(6, Math.round(Number(options.bandPerRow) || 3)))
  // One tracked list per repo (or folder) unless the setting says false.
  shareTracked = options.shareTracked !== false && String(options.shareTracked ?? 'true').toLowerCase() !== 'false'
  on('session.start', async ($, e, next) => {
    try { await $.command.register({ name: 'lilypad', description: 'lilypad: help, track a PR or issue in the band, or untrack it', argumentHint: 'help | track [#1234] | untrack #1234' }) } catch {}
    return next(e)
  })
  // A command that throws would print the engine's error: say what failed as the command's output.
  const answer = async (text: () => Promise<string>) => {
    try {
      return { text: await text(), isTextDisplayOnly: true as const }
    } catch (err) {
      return { text: `lilypad failed: ${String(err)}`, isTextDisplayOnly: true as const }
    }
  }
  on('command.run', { command: 'lilypad' }, ($, e) => answer(async () => {
    const p = parseCommand(e.args ?? '')
    if (p.sub === 'track') return trackCommand($, p.rest)
    if (p.sub === 'untrack') return untrackCommand($, p.rest)
    if (p.sub === 'unknown') return unknownLine(p.word)
    await syncClock($)
    // NO_COLOR, or a surface without color: plain text.
    return helpLines('claude', await pluginVersion($), githubState(), !e.presentation?.isColorless, false).join('\n')
  }))
  // A plain click on a pullywog chip: pullywog writes the PR it names, and it joins the band.
  // Without pullywog nothing writes this value, and the hook never runs.
  on('state.set', PULLYWOG_TRACK, async ($, e, next) => {
    const out = await next(e)
    const v = (e as { value?: unknown }).value
    if (isClick(v)) {
      track($, v.repo, v.number)
      want($, { repo: v.repo, number: v.number, label: '' })
    }
    return out
  }).catch(($, e, next) => next(e))
  // Replies only feed a bare /lilypad track its list: the drawing stays the next hook's.
  // pullywog answers a reply with references without passing it down, so when it sits above
  // lilypad this hook never hears the reply: the end of the turn carries it whatever the order.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && e.answer) {
      const refs = refsIn(e.answer)
      if (refs.length) remember(`turn-${e.turnId}`, refs)
    }
    return next(e)
  })
  // A resumed transcript ends no turn: its replies are heard as they draw.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const refs = refsIn(e.props.text)
    if (refs.length) remember(e.requestId, refs)
    return next(e)
  })

  // Arrows (and a click) move the band's focus ring between chips: the focused chip is the selected one.
  on('ui.focus', ($, e, next) => {
    const prefix = 'lilypad-select-'
    if (e.plugin === 'lilypad' && e.element?.startsWith(prefix)) {
      const key = e.element.slice(prefix.length)
      if (selected !== key) {
        selected = key
        armed = null
        $.ui.invalidate('ui.render')
      }
    }
    return next(e)
  })

  // Design B2e: the tracked PRs as chips above the prompt, `perRow` to a row, driven by the
  // keyboard: arrows move between chips, one key runs an action on the focused one.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const theirs = await next(e)
    void loadTracked($)
    rereadTracked($)
    if (!tracked.length || e.props.hasSurvey) return theirs
    for (const t of tracked) want($, { repo: t.repo, number: t.number, label: '' })

    const { Box, Text, Button, Link } = $.ui.resolve(e)
    // Design R1: the band between two dotted lines. The chips start one cell in, so the dot after
    // the marker sits under the top line's first ┈; a ▎ in the theme's suggestion color marks the
    // selected chip. No fill or underline: a terminal draws an underline in each character's color.
    const INDENT = 1
    // Shorter than this a title says too little to tell PRs apart: fewer chips go on a row instead.
    const MIN_TITLE = 8
    // A line wider than the body wraps, and a second row would move the prompt.
    const W = Math.max(0, e.props.bodyColumns)
    type Run = { text: string; color?: string; bold?: boolean }
    const dots = (n: number) => '┈'.repeat(Math.max(0, n))
    const cut = (s: string, n: number) => (n <= 0 ? '' : s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s)
    const cells = (runs: Run[]) => runs.reduce((n, r) => n + r.text.length, 0)
    // Cut run by run, so a cut line keeps each part's color: a red check count stays red.
    const fit = (runs: Run[], width: number) => {
      const out: Run[] = []
      let left = Math.max(0, width)
      for (const r of runs) {
        if (left <= 0) break
        out.push(r.text.length <= left ? r : { ...r, text: cut(r.text, left) })
        left -= r.text.length
      }
      return out
    }
    const texts = (runs: Run[]) => runs.map((r) => Text({ color: r.color, bold: r.bold, children: [r.text] }))

    const chipRuns = (t: Tracked, room = Infinity): Run[] => {
      const key = keyFor(t.repo, t.number)
      const entry = withAccess(cache.get(key))
      const item = entry?.item
      const runs: Run[] = [selected === key ? { text: '▎', color: 'suggestion' } : { text: ' ' }]
      if (!item) runs.push({ text: `${entry?.access ? '?' : entry?.error ? '×' : '○'} `, color: C.dim }, { text: `#${t.number}`, color: C.link, bold: true })
      else runs.push({ text: entry?.access ? '? ' : `${DOT} `, color: entry?.error || entry?.access ? C.dim : color(item) }, { text: `#${t.number}`, color: C.link, bold: true }, { text: ` ${cut(item.title, room)}`, bold: selected === key })
      // After the title, so a cut title keeps it; its cells count in the chip's width.
      const hint = item && mergeHint(item, viewer)
      if (hint) runs.push({ text: HINT_MARK[hint], color: HINT_COLOR[hint], bold: true })
      return runs
    }

    const chip = (t: Tracked, width: number | null, room: number) => {
      const key = keyFor(t.repo, t.number)
      const runs = chipRuns(t, room)
      // No × on the chip: x (or a click on `x: remove`) removes the selected one.
      if (width !== null) runs.push({ text: ' '.repeat(Math.max(0, width - cells(runs))) })
      return Box({
        key: `lilypad-chip-${key}`, flexDirection: 'row', flexShrink: 0,
        children: [
          // One focus stop per chip, so ↑ ↓ step chip by chip.
          Button({
            key: `lilypad-select-${key}`, label: `select #${t.number}`, plain: true,
            onPress: () => { selected = key; armed = null; $.ui.invalidate('ui.render') },
            children: texts(runs),
          }),
        ],
      })
    }

    // The engine draws a plain hotkey Button as `o: open`: the width math counts it that way.
    const keyList: { letter: string; label: string; el: RenderElement }[] = []
    const hotkey = (letter: string, label: string, onPress: () => unknown) => {
      const el = Button({ key: `lilypad-${letter}`, hotkey: letter, label, plain: true, onPress })
      keyList.push({ letter, label, el })
      return el
    }

    const picked = tracked.find((t) => keyFor(t.repo, t.number) === selected)
    const item = picked ? cache.get(keyFor(picked.repo, picked.number))?.item : undefined
    const keys: RenderElement[] = []
    if (picked) {
      const key = keyFor(picked.repo, picked.number)
      if (item) {
        const isOpen = item.kind === 'pr' && (item.state === 'OPEN' || item.state === 'DRAFT')
        const runIds = [...new Set((item.failing ?? []).flatMap((f) => /\/actions\/runs\/(\d+)/.exec(f.url ?? '')?.[1] ?? []))]
        const refresh = () => { cache.delete(key); want($, { repo: item.repo, number: item.number, label: '' }) }
        const web = ['gh', item.kind === 'pr' ? 'pr' : 'issue', 'view', String(item.number), '--repo', item.repo, '--web']
        if (isOpen && item.author !== viewer) {
          keys.push(hotkey('a', armed === key ? 'press again to approve' : 'approve', async () => {
            if (armed !== key) { armed = key; $.ui.invalidate('ui.render'); return }
            armed = null
            await act($, ['gh', 'pr', 'review', String(item.number), '--repo', item.repo, '--approve'], `approved #${item.number}`)
            refresh()
          }))
          // A review that asks for changes needs a comment: it opens the PR in the browser.
          keys.push(hotkey('r', 'request changes', () => act($, web, `opened #${item.number} to request changes`)))
        }
        if (runIds.length) {
          keys.push(hotkey('f', 're-run failed', async () => {
            for (const run of runIds) await act($, ['gh', 'run', 'rerun', run, '--failed', '--repo', item.repo], `re-running the failed jobs of #${item.number}`)
            refresh()
          }))
        }
        keys.push(hotkey('o', 'open', () => act($, web, `opened #${item.number}`)))
        keys.push(hotkey('c', 'copy link', () => copyLink($, item, e.surface)))
      }
      keys.push(hotkey('x', 'remove', () => untrack($, key)))
    }

    const groups: Tracked[][] = [[], [], []]
    for (const t of tracked) groups[groupOf(cache.get(keyFor(t.repo, t.number))?.item)]!.push(t)
    const flat = groups.flat()
    // Columns take only what their chips need, so short titles leave room for long ones; one title
    // length for all keeps the cut even across the band. A narrow body or a high bandPerRow puts
    // fewer chips on a row until the titles keep MIN_TITLE.
    const titleOf = (t: Tracked) => cache.get(keyFor(t.repo, t.number))?.item?.title.length ?? 0
    let per = perRow
    let lines: Tracked[][]
    let widths: number[]
    let cap: number
    for (;;) {
      lines = []
      for (let i = 0; i < flat.length; i += per) lines.push(flat.slice(i, i + per))
      const cols = Math.max(...lines.map((l) => l.length))
      const widthsAt = (c: number) => Array.from({ length: cols }, (_, i) => Math.max(0, ...lines.map((l) => (l[i] ? cells(chipRuns(l[i]!)) - titleOf(l[i]!) + Math.min(titleOf(l[i]!), c) : 0))) + (i < cols - 1 ? 3 : 0))
      const min = per > 1 ? MIN_TITLE : 1
      cap = Math.max(0, ...flat.map(titleOf))
      while (cap > min && widthsAt(cap).reduce((n, w) => n + w, 0) > W - INDENT) cap--
      widths = widthsAt(cap)
      if (per === 1 || widths.reduce((n, w) => n + w, 0) <= W - INDENT) break
      per--
    }
    const rows = lines.map((l) => Box({
      flexDirection: 'row', paddingLeft: INDENT,
      children: l.map((t, i) => chip(t, i < l.length - 1 ? widths[i]! : null, cap)),
    }))

    // No fold of our own: the engine's [-] and ctrl+x ctrl+a fold the whole band, and draw that
    // [-] on the blank row above the top line, which marginTop keeps for it.
    const need = groups[0]!.length
    const head: Run[] = [{ text: '┈┈ ', color: C.dim }, { text: 'tracked prs' }, { text: ` · ${tracked.length}`, color: C.dim }, ...(need ? [{ text: ` · ${need} need you`, color: C.warn }] : []), { text: ' ' }]
    const top = Box({
      flexDirection: 'row', paddingLeft: 2, marginTop: 1,
      children: texts(fit([...head, { text: dots(W - 2 - cells(head)), color: C.dim }], W - 2)),
    })

    // The bottom line keeps one row whatever is selected, so selecting never moves the prompt. Room
    // goes first from the checks' words, then the author and age, then keys from the end; x goes
    // last, since it is how a PR leaves the band.
    let bottom: RenderElement
    if (!picked) bottom = Box({ key: 'lilypad-bottom', flexDirection: 'row', paddingLeft: 2, children: [Text({ color: C.dim, children: [dots(W - 2)] })] })
    else {
      const width = W - 2
      const c = item?.checks
      const checksRun = (short: boolean): Run | null => !c?.total ? null
        : c.failed ? { text: short ? `✗ ${c.failed}/${c.total}` : `✗ ${c.failed} of ${c.total} checks failed`, color: C.closed }
        : c.pending ? { text: short ? `◌ ${c.total - c.pending}/${c.total}` : '◌ checks running', color: C.warn }
        : { text: short ? `✓ ${c.ok}/${c.total}` : '✓ checks passed', color: C.open }
      const words = item ? [item.author, age(item.created)].filter(Boolean).join(' · ') : ''
      const num = `#${picked.number}`
      const keys = [...keyList]
      const keysLength = () => keys.reduce((n, k, i) => n + (i ? 3 : 0) + k.letter.length + 2 + k.label.length, 0)
      const lead = 3 + num.length + 3
      let room = width - lead - keysLength() - 2
      let checks = checksRun(false)
      const detailOf = (w: string) => (w ? 1 + w.length : 0) + (checks ? (w ? 3 : 1) + checks.text.length : 0)
      if (checks && detailOf(words) > room) checks = checksRun(true)
      let shown = words
      if (detailOf(shown) > room) {
        const spare = room - 1 - (checks ? 3 + checks.text.length : 0)
        shown = spare >= 2 ? cut(words, spare) : ''
      }
      if (detailOf(shown) > room) checks = null
      while (room < 0 && keys.length) {
        const i = keys.map((k) => k.letter === 'x').lastIndexOf(false)
        keys.splice(i < 0 ? keys.length - 1 : i, 1)
        room = width - lead - keysLength() - 2
      }
      const before: Run[] = [
        { text: '┈┈ ', color: C.dim }, { text: num, color: C.link, bold: true },
        ...(shown ? [{ text: ` ${shown}`, color: C.dim }] : []),
        ...(checks ? [{ text: shown ? ' · ' : ' ', color: C.dim }, checks] : []),
        ...(keys.length ? [{ text: ' · ', color: C.dim }] : []),
      ]
      // Buttons cannot be cut: the runs around them take what the keys leave.
      const fixed = fit(before, width - keysLength())
      const used = cells(fixed) + keysLength()
      bottom = Box({
        key: 'lilypad-bottom', flexDirection: 'row', paddingLeft: 2,
        children: [
          ...texts(fixed),
          ...keys.flatMap((k, i) => (i ? [Text({ color: C.dim, children: [' · '] }), k.el] : [k.el])),
          ...(width - used > 0 ? [Text({ color: C.dim, children: [` ${dots(width - used - 1)}`] })] : []),
        ],
      })
    }
    const ours = Box({ key: 'lilypad-band', flexDirection: 'column', children: [top, ...rows, bottom] })
    return theirs ? Box({ flexDirection: 'column', children: [ours, theirs] }) : ours
  })
}
