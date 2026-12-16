import { expect, mock, test } from 'claude-code/testing'

const PR = {
  __typename: 'PullRequest', number: 1319, title: 'fix: round VAT per line', url: 'https://github.com/acme/pos-api/pull/1319',
  state: 'OPEN', isDraft: false, author: { login: 'lgreen' }, additions: 184, deletions: 37, changedFiles: 9, reviewDecision: 'CHANGES_REQUESTED',
  createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), mergedAt: null, closedAt: null,
  statusCheckRollup: { contexts: { totalCount: 2, checkRunCountsByState: [{ state: 'SUCCESS', count: 1 }, { state: 'FAILURE', count: 1 }], statusContextCountsByState: [], nodes: [{ __typename: 'CheckRun', name: 'build', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'e2e / it-receipts', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/pos-api/actions/runs/7/job/9' }] } },
  latestReviews: { nodes: [{ state: 'APPROVED', author: { login: 'mrossi' } }, { state: 'CHANGES_REQUESTED', author: { login: 'me' } }] },
  reviewThreads: { nodes: [{ isResolved: false, path: 'src/Vat.cs', line: 88 }, { isResolved: true, path: 'src/A.cs', line: 1 }] },
  files: { nodes: [{ path: 'src/Vat.cs', additions: 92, deletions: 21 }] },
}
const MERGED = { ...PR, number: 1307, title: 'feat: export (#1250, other/lib#3)', url: 'https://github.com/acme/pos-api/pull/1307', state: 'MERGED', mergedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), statusCheckRollup: null }
const ISSUE = { __typename: 'Issue', number: 1250, title: 'Till says what is missing', url: 'https://github.com/acme/pos-api/issues/1250', state: 'OPEN', stateReason: null, author: { login: 'kpark' }, comments: { totalCount: 4 }, createdAt: PR.createdAt, closedAt: null }

const message = (text: string) => ({
  plugin: 'lilypad',
  component: 'AssistantMessage',
  requestId: 'msg-1',
  surface: 'terminal',
  viewport: { columns: 120, rows: 40 },
  props: { text, isFirstOfReply: true },
}) as const

// A row as the terminal shows it: a plain hotkey Button draws as `o: open`, the engine's prefix
// and its label, whatever children it has.
type Drawn = { type?: string; props?: Record<string, unknown>; children?: unknown[] } | string
const shown = (n: unknown): string => {
  if (typeof n === 'string') return n
  const d = n as Exclude<Drawn, string>
  if (d.type === 'Button' && d.props?.hotkey) return `${d.props.hotkey}: ${d.props.label}`
  return (d.children ?? []).map(shown).join('')
}
// The band's drawn rows: one per child of its column.
const bandRows = async (ui: { find: (q: { key: string }) => Promise<{ children: unknown[] } | undefined> }) => ((await ui.find({ key: 'lilypad-band' }))?.children ?? []).map(shown)

// pullywog, as far as lilypad hears it: a plain click on one of its chips writes its `track` value.
// This stand-in writes it when the test runs its `click` command.
const pullywog = { name: 'pullywog', register: ((on: (...a: unknown[]) => void) => {
  on('command.run', { command: 'click' }, async ($: { state: { set: (...a: unknown[]) => Promise<unknown> } }, e: { args?: string }) => {
    const [repo, number] = String(e.args).split('#')
    await $.state.set({ plugin: 'pullywog', key: 'track' }, { repo, number: Number(number), at: Date.now() })
    return { text: 'clicked', isTextDisplayOnly: true }
  })
}) as never }
const click = ($: { command: { run: (e: never) => Promise<unknown> } }, ref: string) => $.command.run({ command: 'click', args: ref } as never)

const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

test('a click on a pullywog chip tracks the PR in the band, with actions for the selected chip', { plugins: [pullywog] }, async ($, on) => {
  const clock = mock.clock(on)
  const runs: string[][] = []
  const stdins: string[] = []
  // The first powershell.exe call fails, as on a machine without Windows PowerShell.
  let powershellWorks = true
  const copies: string[] = []
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    if (e.argv[0] === 'powershell.exe') {
      stdins.push(String(e.init?.stdin ?? ''))
      return powershellWorks ? ok('') : { value: { exitCode: 1, stdout: '', stderr: 'not found', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'api') return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }))
    return ok('')
  })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.copy', ($, e) => (copies.push(e.text), { value: { isCopied: true } }) as never)
  await click($, 'acme/pos-api#1319')
  await clock.settle()

  const bandInput = {
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as const
  const band = await $.ui.mount(bandInput as never)
  await clock.settle()
  // The click tracked #1319 and selected it: its chip and the hotkey row show.
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1319' })).toBeDefined()
  // Design R1: a ▎ in the theme's suggestion color marks the selected chip; the chip is the dot,
  // number and title only; the dotted top line counts the PRs, with [-]. No fill or underline anywhere.
  const texts = await band.findAll({ type: 'Text' })
  const said = texts.map((t) => String(t.text))
  expect(texts.find((t) => String(t.text) === '▎')?.props.color).toBe('suggestion')
  expect(said).toContain('#1319')
  expect(said).toContain(' fix: round VAT per line')
  expect(said).not.toContain('waiting   ')
  expect(texts.some((t) => t.props.backgroundColor || t.props.underline)).toBe(false)
  const lineOf = async (key: string) => (await band.find({ key }))
  expect(said.slice(said.indexOf('┈┈ '), said.indexOf('┈┈ ') + 3).join('')).toBe('┈┈ tracked prs · 1')
  // 115 body columns: two of indent, then the top line runs to the band's edge.
  const topLine = (await bandRows(band))[0]!
  // No fold of ours: the engine's [-] folds the band, so the top line is plain text to its end.
  expect(topLine).toMatch(/^┈┈ tracked prs · 1 ┈+$/)
  expect(2 + topLine.length).toBe(115)
  expect(await lineOf('lilypad-fold')).toBeUndefined()
  // One blank row above the top line, where the engine draws its own [-].
  expect((await band.findAll({ type: 'Box' })).filter((b) => b.props.marginTop === 1)).toHaveLength(1)
  // The bottom line: the selected PR's number, author, age and checks, then its keys as the engine
  // draws them, on one row of 115 cells: the checks shorten to a count in their color, then the author and age.
  const rows = await bandRows(band)
  const bottom = rows.at(-1)!
  expect(2 + bottom.length).toBeLessThanOrEqual(115)
  expect(bottom).toMatch(/^┈┈ #1319 lgr… · ✗ 1\/2 · a: approve · r: request changes · f: re-run failed · o: open · c: copy link · x: remove ┈*$/)
  expect(texts.find((t) => String(t.text) === '✗ 1/2')?.props.color).toBe('ansi256(1)')
  for (const r of rows) expect(r.length).toBeLessThanOrEqual(115)
  const hotkeys = (await band.findAll({ type: 'Button' })).flatMap((b) => (b.props.hotkey ? [`${b.props.hotkey}: ${b.props.label}`] : []))
  expect(hotkeys).toEqual(['a: approve', 'r: request changes', 'f: re-run failed', 'o: open', 'c: copy link', 'x: remove'])

  // c: the link as rich text (the clipboard's HTML format) and as plain text, through Windows PowerShell.
  await band.press({ key: 'lilypad-c' })
  await clock.settle()
  const sent = JSON.parse(stdins[0]!) as { html: string; text: string }
  expect(sent.text).toBe(`fix: round VAT per line (#1319)\n${PR.url}`)
  const fragment = `<a href="${PR.url}">fix: round VAT per line</a> acme/pos-api#1319`
  expect(sent.html).toContain(`<!--StartFragment-->${fragment}<!--EndFragment-->`)
  // The header's offsets point at the fragment (all ASCII here, so bytes are characters).
  const start = Number(/StartFragment:(\d+)/.exec(sent.html)![1])
  const end = Number(/EndFragment:(\d+)/.exec(sent.html)![1])
  expect(sent.html.slice(start, end)).toBe(fragment)
  expect(copies).toEqual([])
  // Without Windows PowerShell it falls back to Claude Code's own copy, plain text.
  powershellWorks = false
  await band.press({ key: 'lilypad-c' })
  await clock.settle()
  expect(copies).toEqual([`fix: round VAT per line (#1319)\n${PR.url}`])

  // f: the failing check's run (…/actions/runs/7) is re-run, failed jobs only.
  await band.press({ key: 'lilypad-f' })
  await clock.settle()
  expect(runs).toContainEqual(['gh', 'run', 'rerun', '7', '--failed', '--repo', 'acme/pos-api'])

  // a: approving takes two presses; only the second runs gh.
  await band.press({ key: 'lilypad-a' })
  expect(runs.some((r) => r[1] === 'pr' && r[2] === 'review')).toBe(false)
  expect((await band.find({ key: 'lilypad-a' }))?.props.label).toBe('press again to approve')
  // Armed, the longer label still fits the one row.
  expect((await bandRows(band)).at(-1)!.length).toBeLessThanOrEqual(113)
  expect((await bandRows(band)).at(-1)).toMatch(/a: press again to approve · .*x: remove/)
  await band.press({ key: 'lilypad-a' })
  await clock.settle()
  expect(runs).toContainEqual(['gh', 'pr', 'review', '1319', '--repo', 'acme/pos-api', '--approve'])

  // o opens it in the browser through gh.
  await band.press({ key: 'lilypad-o' })
  await clock.settle()
  expect(runs).toContainEqual(['gh', 'pr', 'view', '1319', '--repo', 'acme/pos-api', '--web'])

  // x removes it, and the band goes away with the last chip.
  await band.press({ key: 'lilypad-x' })
  await clock.settle()
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1319' })).toBeUndefined()

  // A second click on the same chip writes a new `at`, so it tracks the PR again.
  await click($, 'acme/pos-api#1319')
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1319' })).toBeDefined()
})

test('keeps tracked PRs per session when shareTracked is off', { options: { shareTracked: false }, plugins: [pullywog] }, async ($, on) => {
  const clock = mock.clock(on)
  const day = 86_400_000
  // The store as a plain object, so the test can read back what the mod wrote.
  const store: Record<string, unknown> = {
    'tracked.other': { at: Date.now() - day, items: [{ repo: 'acme/pos-api', number: 1250 }] },
    'tracked.old': { at: Date.now() - 30 * day, items: [{ repo: 'acme/pos-api', number: 2 }] },
  }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('session.id', () => ({ value: 'session-a' }))
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE } } }))))
  const bandInput = {
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as const
  const band = await $.ui.mount(bandInput as never)
  await clock.settle()
  // Nothing of the other session.
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1250' })).toBeUndefined()

  await click($, 'acme/pos-api#1319')
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1319' })).toBeDefined()
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1250' })).toBeUndefined()

  // Saved under this session; the idle session's list is gone, the recent one stays.
  expect((store['tracked.session-a'] as { items: unknown[] }).items).toEqual([{ repo: 'acme/pos-api', number: 1319 }])
  expect(store['tracked.old']).toBeUndefined()
  expect(store['tracked.other']).toBeDefined()
})

test('a value pullywog writes that names no PR changes nothing', { plugins: [pullywog] }, async ($, on) => {
  const clock = mock.clock(on)
  const runs: string[][] = []
  on('process.run', ($, e) => (runs.push([...e.argv]), e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }))))
  const store: Record<string, unknown> = {}
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  for (const ref of ['acme/pos-api#0', 'acme/pos-api#x', 'no repo#12', '#12']) await click($, ref)
  await clock.settle()
  const band = await $.ui.mount(bandEvent)
  await clock.settle()
  expect(await band.find({ key: 'lilypad-band' })).toBeUndefined()
  expect(runs.filter((r) => r[1] === 'api')).toEqual([])
})

test('shares tracked PRs per repo and groups them: needs you, waiting, done', async ($, on) => {
  const clock = mock.clock(on)
  const MINE = { ...PR, number: 1400, title: 'feat: export the day', url: 'https://github.com/acme/pos-api/pull/1400', author: { login: 'me' }, reviewDecision: null, latestReviews: { nodes: [] } }
  const ASKED = { ...PR, reviewRequests: { nodes: [{ requestedReviewer: { login: 'me' } }] } }
  const store: Record<string, unknown> = {
    // Tracked in another session of this repo: this one shows it.
    'tracked.repo.acme/pos-api': { at: Date.now(), items: [1250, 1307, 1319, 1400].map((number) => ({ repo: 'acme/pos-api', number })) },
    'tracked.repo.acme/other': { at: Date.now(), items: [{ repo: 'acme/other', number: 5 }] },
  }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('session.id', () => ({ value: 'session-b' }))
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: ASKED, n1250: ISSUE, n1307: MERGED, n1400: MINE } } }))))
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'lilypad-select-acme/other#5' })).toBeUndefined()
  // #1319 asks for your review and #1400 is yours with a failing check: they need you. The open
  // issue waits. #1307 is merged. The band keeps that order, with no group labels; the top line
  // counts the two that need you in the warn color.
  const texts = await band.findAll({ type: 'Text' })
  const said = texts.map((t) => String(t.text))
  const at = (s: string) => said.indexOf(s)
  expect(at('needs you ')).toBe(-1)
  expect(texts.find((t) => String(t.text) === ' · 2 need you')?.props.color).toBe('ansi256(3)')
  expect(at('#1319')).toBeGreaterThanOrEqual(0)
  expect(at('#1319')).toBeLessThan(at('#1400'))
  expect(at('#1400')).toBeLessThan(at('#1250'))
  expect(at('#1250')).toBeLessThan(at('#1307'))
  // Nothing selected: the bottom line is a bare dotted rule across the band.
  expect(said.at(-1)).toBe('┈'.repeat(113))
  // Three to a row; each column as wide as its longest chip and a gap of 3.
  const rows = (await band.findAll({ type: 'Box' })).filter((b) => b.props.paddingLeft === 1)
  expect(rows).toHaveLength(2)

  // x removes the selected chip from the repo's list, which every session of the repo reads.
  const lines = async () => (await bandRows(band)).length
  const before = await lines()
  await band.press({ key: 'lilypad-select-acme/pos-api#1250' })
  // Selecting fills the bottom line and adds no row; an issue has no checks to word.
  expect(await lines()).toBe(before)
  expect((await bandRows(band)).at(-1)).toMatch(/^┈┈ #1250 kpark · 2d · o: open · c: copy link · x: remove ┈+$/)
  await band.press({ key: 'lilypad-x' })
  await clock.settle()
  expect((store['tracked.repo.acme/pos-api'] as { items: { number: number }[] }).items.map((t) => t.number)).toEqual([1307, 1319, 1400])
  expect(store['tracked.session-b']).toBeUndefined()

  // Another session removes #1319. This one's copy still holds it; removing #1307 here must not
  // write #1319 back.
  const numbers = () => (store['tracked.repo.acme/pos-api'] as { items: { number: number }[] }).items.map((t) => t.number)
  store['tracked.repo.acme/pos-api'] = { at: Date.now(), items: [1307, 1400].map((number) => ({ repo: 'acme/pos-api', number })) }
  await band.press({ key: 'lilypad-select-acme/pos-api#1307' })
  await band.press({ key: 'lilypad-x' })
  await clock.settle()
  expect(numbers()).toEqual([1400])
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1319' })).toBeUndefined()

  // An idle session picks another session's change up on the timer, with no redraw of its own.
  store['tracked.repo.acme/pos-api'] = { at: Date.now(), items: [] }
  await clock.advance(5_000)
  await clock.settle()
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1400' })).toBeUndefined()
})

test('a folder outside git keeps one tracked list for its sessions', async ($, on) => {
  const clock = mock.clock(on)
  const store: Record<string, unknown> = { 'tracked.dir./work/notes': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('session.id', () => ({ value: 'session-c' }))
  on('session.cwd', () => ({ value: '/work/notes' }))
  // gh finds no repo here.
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? { value: { exitCode: 1, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false } } : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }))))
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1319' })).toBeDefined()
})

test('a session that moves to another folder switches to that folder\'s tracked list', async ($, on) => {
  const clock = mock.clock(on)
  const store: Record<string, unknown> = {
    'tracked.repo.acme/pos-api': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }] },
    'tracked.dir./work/notes': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1250 }] },
  }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('session.id', () => ({ value: 'session-d' }))
  let cwd = '/work/pos'
  on('session.cwd', () => ({ value: cwd }))
  // Only /work/pos is a clone of acme/pos-api; /work/notes is no git repo.
  on('process.run', ($, e) => {
    if (e.argv[1] !== 'repo') return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE } } }))
    return e.init?.cwd === '/work/pos' ? ok('acme/pos-api\n') : { value: { exitCode: 1, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1319' })).toBeDefined()

  // /cd to a folder outside git: the timer that rereads the shared list picks the folder's list.
  cwd = '/work/notes'
  await clock.advance(5_000)
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1250' })).toBeDefined()
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1319' })).toBeUndefined()
})

test('the band never draws wider than a narrow body, six to a row asked or not', { options: { bandPerRow: 6 } }, async ($, on) => {
  const clock = mock.clock(on)
  const MINE = { ...PR, number: 1400, title: 'feat: export the day', url: 'https://github.com/acme/pos-api/pull/1400', author: { login: 'me' }, reviewDecision: null, latestReviews: { nodes: [] } }
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: [1250, 1307, 1319, 1400].map((number) => ({ repo: 'acme/pos-api', number })) } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE, n1307: MERGED, n1400: MINE } } }))))
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 80, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 75 },
  } as never)
  await clock.settle()
  await clock.settle()
  // 2 cells of indent sit before the top and bottom lines, 1 before the chip rows.
  const fits = async () => {
    const rows = await bandRows(band)
    rows.forEach((r, i) => expect(r.length + (i === 0 || i === rows.length - 1 ? 2 : 1)).toBeLessThanOrEqual(75))
    return rows
  }
  // Four chips do not fit one row of 75 cells: they wrap to more rows, none wider than the body.
  expect((await fits()).length).toBeGreaterThan(3)
  await band.press({ key: 'lilypad-select-acme/pos-api#1319' })
  // Selected at 75 cells: keys go from the end, x: remove stays.
  const bottom = (await fits()).at(-1)!
  expect(bottom).toMatch(/x: remove/)
  expect(bottom).not.toMatch(/c: copy link/)
})

test('a ⇡ on your own PR: green when ready, yellow when unstable; a red ⇞ on conflicts; none once merged', async ($, on) => {
  const clock = mock.clock(on)
  // #1 has the longest title of its column, so its column's width comes from the chip with the ⇡.
  const own = (number: number, mergeStateStatus: string | null, over: Record<string, unknown> = {}) =>
    ({ ...PR, number, title: number === 1 ? 'own 1 with a title long enough to be cut in a narrow band' : `own ${number}`, url: `https://github.com/acme/pos-api/pull/${number}`, author: { login: 'me' }, mergeStateStatus, ...over })
  const repository = {
    n1: own(1, 'CLEAN'), n2: own(2, 'BLOCKED'), n3: own(3, 'BEHIND'), n4: own(4, 'UNSTABLE'), n5: own(5, 'DIRTY'),
    n6: own(6, 'CLEAN', { isDraft: true }), n7: own(7, null), n8: { ...own(8, 'CLEAN'), author: { login: 'lgreen' } }, n1250: ISSUE,
    n9: own(9, 'HAS_HOOKS'), n10: own(10, 'UNKNOWN', { state: 'MERGED', mergedAt: MERGED.mergedAt }), n11: { ...own(11, 'UNSTABLE'), author: { login: 'lgreen' } },
    n12: { ...own(12, 'UNKNOWN', { state: 'MERGED', mergedAt: MERGED.mergedAt }), author: { login: 'lgreen' } }, n13: own(13, 'UNSTABLE', { isDraft: true }),
    n14: own(14, 'CLEAN', { state: 'CLOSED', closedAt: MERGED.mergedAt }), n15: { ...own(15, 'DIRTY'), author: { login: 'lgreen' } },
    n16: own(16, 'DIRTY', { state: 'MERGED', mergedAt: MERGED.mergedAt }),
  }
  const numbers = [1, 2, 3, 4, 5, 6, 7, 8, 1250, 9, 10, 11, 12, 13, 14, 15, 16]
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: numbers.map((number) => ({ repo: 'acme/pos-api', number })) } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository } }))))
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 80, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 75 },
  } as never)
  await clock.settle()
  await clock.settle()
  const chipText = async (n: number) => (await band.find({ key: `lilypad-select-acme/pos-api#${n}` }))!.children.map(shown).join('')
  const one = await chipText(1)
  // Cut to fit 75 cells, the ⇡ stays after the …, green and bold.
  expect(one).toMatch(/… ⇡ *$/)
  // The ⇡'s color and weight on chip n, or undefined when it has none.
  const markOf = async (n: number) => {
    const walk = (d: unknown): [unknown, unknown, unknown] | undefined => {
      if (!d || typeof d !== 'object') return undefined
      const e = d as { type?: string; props?: Record<string, unknown>; children?: unknown[] }
      if (e.type === 'Text' && [' ⇡', ' ⇞'].includes((e.children ?? []).join(''))) return [(e.children ?? []).join('').trim(), e.props?.color, e.props?.bold]
      for (const c of e.children ?? []) { const hit = walk(c); if (hit) return hit }
      return undefined
    }
    return walk(await band.find({ key: `lilypad-select-acme/pos-api#${n}` }))
  }
  expect(await markOf(1)).toEqual(['⇡', 'ansi256(2)', true])
  expect(await markOf(9)).toEqual(['⇡', 'ansi256(2)', true])
  expect(await markOf(4)).toEqual(['⇡', 'ansi256(3)', true])
  expect(await markOf(5)).toEqual(['⇞', 'ansi256(1)', true])
  for (const n of [2, 3, 6, 7, 8, 1250, 10, 11, 12, 13, 14, 15, 16]) expect(await chipText(n)).not.toMatch(/[⇡⇞]/)
  const rows = await bandRows(band)
  // The ⇡ counts in its column's width: the full 3-cell gap follows it before the next chip.
  expect(rows[1]).toMatch(/⇡ {3}[ ▎]⬤/)
  rows.forEach((r, i) => expect(r.length + (i === 0 || i === rows.length - 1 ? 2 : 1)).toBeLessThanOrEqual(75))
})

test('no ⇞ on your own PR with conflicts while the viewer is unknown', async ($, on) => {
  const clock = mock.clock(on)
  const dirty = { ...PR, author: { login: 'me' }, mergeStateStatus: 'DIRTY' }
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: null, repository: { n1319: dirty } } }))))
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect((await band.find({ key: 'lilypad-select-acme/pos-api#1319' }))!.children.map(shown).join('')).toContain('fix: round VAT per line')
  expect((await bandRows(band)).join('\n')).not.toContain('⇞')
})

test('no ⇡ while the viewer is unknown; an idle band asks every 10 s while busy, every 5 min once settled', async ($, on) => {
  const clock = mock.clock(on)
  const clean = { ...PR, author: { login: 'me' }, mergeStateStatus: 'CLEAN' }
  let asked = 0
  let status = 'UNKNOWN'
  let viewer: { login: string } | null = null
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return { value: { exitCode: 1, stdout: '', stderr: 'not logged in', isStdoutTruncated: false, isStderrTruncated: false } }
    asked++
    return ok(JSON.stringify({ data: { viewer, repository: { n1319: { ...clean, mergeStateStatus: status } } } }))
  })
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  const marks = async () => (await band.findAll({ type: 'Text' })).filter((t) => String(t.text) === ' ⇡').length
  expect(asked).toBe(1)
  expect(await marks()).toBe(0)
  // UNKNOWN is busy: 10 s later the timer asks again without a redraw.
  status = 'CLEAN'
  await clock.advance(10_000)
  await clock.settle()
  expect(asked).toBe(2)
  // The viewer is still unknown: a CLEAN PR gets no ⇡ until GitHub names the viewer.
  expect(await marks()).toBe(0)
  // CLEAN, checks done, no review asked: settled, so the next ask comes after 5 minutes, not 10 s.
  viewer = { login: 'me' }
  await clock.advance(290_000)
  await clock.settle()
  expect(asked).toBe(2)
  await clock.advance(10_000)
  await clock.settle()
  expect(asked).toBe(3)
  expect(await marks()).toBe(1)
})

test('asks GitHub directly with the token from gh, once; re-reads it on 401; falls back to gh', async ($, on) => {
  const clock = mock.clock(on)
  const runs: string[][] = []
  const tokens = ['tok-1', 'tok-2']
  const body = JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1307: MERGED } } })
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return ok(`${tokens.shift() ?? ''}\n`)
    return ok(body)
  })
  const sent: { url: string; auth?: string; agent?: string }[] = []
  const queries: string[] = []
  let status = 200
  on('http.fetch', ($, e) => {
    const h = e.init?.headers ?? {}
    queries.push(String(e.init?.body))
    sent.push({ url: e.url, auth: h.Authorization, agent: h['User-Agent'] })
    if (status === 0) throw new Error('offline')
    if (status === -1) throw new TypeError('fetch failed')
    return { value: { status, ok: status === 200, headers: {}, text: status === 200 ? body : '{"message":"Bad credentials"}' } }
  })
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: [1319, 1307].map((number) => ({ repo: 'acme/pos-api', number })) } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const toasts: string[] = []
  on('ui.toast', ($, e) => (toasts.push(JSON.stringify(e)), { value: undefined }) as never)
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect(sent).toEqual([{ url: 'https://api.github.com/graphql', auth: 'bearer tok-1', agent: 'lilypad' }])
  expect(runs.filter((r) => r[1] === 'api')).toHaveLength(0)
  expect(await band.find({ key: 'lilypad-select-acme/pos-api#1319' })).toBeDefined()
  // #1319 is settled (no pending checks, review decided): its repo waits 5 minutes. The merged
  // #1307 is left out of every poll.
  await clock.advance(60_000)
  expect(sent).toHaveLength(1)
  await clock.advance(250_000)
  await clock.settle()
  expect(sent).toHaveLength(2)
  expect(runs.filter((r) => r[1] === 'auth')).toEqual([['gh', 'auth', 'token', '--hostname', 'github.com']])
  // 401: read the token again and retry once; refused again, gh answers.
  status = 401
  await clock.advance(300_000)
  await clock.settle()
  expect(sent.slice(2).map((s) => s.auth)).toEqual(['bearer tok-1', 'bearer tok-2'])
  expect(runs.filter((r) => r[1] === 'auth')).toHaveLength(2)
  expect(runs.filter((r) => r[1] === 'api').at(-1)).toEqual(['gh', 'api', 'graphql', '--input', '-'])
  const ghCalls = () => runs.filter((r) => r[1] === 'api').length
  // Each later turn: whether it tried HTTP first, and whether gh answered.
  const turn = async () => {
    const [s, g] = [sent.length, ghCalls()]
    await clock.advance(300_000)
    await clock.settle()
    return [sent.length - s, ghCalls() - g]
  }
  // The refused token keeps HTTP off for 5 min, and the next turn falls on that edge.
  status = 200
  await turn()
  // http throws (no network): HTTP is tried, gh answers.
  status = 0
  expect(await turn()).toEqual([1, 1])
  // A redirect is not followed with the token on it: gh answers.
  status = 302
  expect(await turn()).toEqual([1, 1])
  // A TypeError (a build without $.http, or a failed fetch) turns HTTP off for 5 min, not for good.
  status = -1
  expect(await turn()).toEqual([1, 1])
  status = 200
  await turn()
  expect(await turn()).toEqual([1, 0])
  // The merged PR was never asked again: every query after the first names only #1319.
  expect(queries[0]).toContain('n1307:')
  expect(queries.slice(1).length).toBeGreaterThan(0)
  for (const q of queries.slice(1)) expect([q.includes('n1319:'), q.includes('n1307:')]).toEqual([true, false])
  // And the token is in no store value and no toast.
  expect(JSON.stringify(store)).not.toContain('tok-')
  expect(toasts.join('')).not.toContain('tok-')
})

const tracking = (on: Parameters<Parameters<typeof test>[1]>[1], numbers: number[]) => {
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: numbers.map((number) => ({ repo: 'acme/pos-api', number })) } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
}
const bandEvent = {
  plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
  viewport: { columns: 120, rows: 40 },
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
} as never
const textOf = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: unknown }[]> }) => (await ui.findAll({ type: 'Text' })).map((t) => String(t.text)).join('\n')
const failed = (stderr: string) => ({ value: { exitCode: 1, stdout: '', stderr, isStdoutTruncated: false, isStderrTruncated: false } })

test('a busy repo that does not change backs off to 5 min; a reply asks GitHub nothing', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  let checks = PR.statusCheckRollup
  const waiting = () => ({ ...PR, reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED', statusCheckRollup: checks })
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: waiting() } } }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  // A reply only feeds /lilypad track's list: pullywog draws it and asks GitHub on its own.
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  const start = asked
  const at = async (ms: number) => (await clock.advance(ms), await clock.settle(), asked - start)
  // REVIEW_REQUIRED is busy, and nothing changes: 10 s, then 20 s, then 40 s...
  expect(await at(10_000)).toBe(1)
  expect(await at(10_000)).toBe(1)
  expect(await at(10_000)).toBe(2)
  expect(await at(30_000)).toBe(2)
  expect(await at(10_000)).toBe(3)
  // A check run starts: back to 10 s.
  checks = { contexts: { ...PR.statusCheckRollup.contexts, totalCount: 3 } }
  expect(await at(80_000)).toBe(4)
  expect(await at(10_000)).toBe(5)
})

test('your own PR that cannot merge yet is asked every 5 s with no backoff, until it is ready', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  let status = 'BLOCKED'
  const mine = () => ({ ...PR, author: { login: 'me' }, reviewDecision: status === 'CLEAN' ? 'APPROVED' : 'REVIEW_REQUIRED', mergeStateStatus: status, statusCheckRollup: null })
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: mine() } } }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  await clock.settle()
  await clock.settle()
  const start = asked
  const at = async (ms: number) => (await clock.advance(ms), await clock.settle(), asked - start)
  // Three minutes of REVIEW_REQUIRED that never changes: one ask every 5 s, no doubling.
  for (let i = 1; i <= 36; i++) expect(await at(5_000)).toBe(i)
  // Approved and CLEAN: ready, so it falls to the settled rate.
  status = 'CLEAN'
  expect(await at(5_000)).toBe(37)
  expect(await at(290_000)).toBe(37)
  expect(await at(10_000)).toBe(38)
})

test('your own tracked PR with a yellow ⇡ can merge: it backs off from 10 s like any busy PR', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  const unstable = { ...PR, author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'UNSTABLE', statusCheckRollup: null }
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: unstable } } }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  await clock.settle()
  await clock.settle()
  const start = asked
  const at = async (ms: number) => (await clock.advance(ms), await clock.settle(), asked - start)
  expect(await at(5_000)).toBe(0)
  expect(await at(5_000)).toBe(1)
  expect(await at(10_000)).toBe(1)
  expect(await at(10_000)).toBe(2)
})

test('a GitHub quota below 1000 points drops your 5 s PR to 10 s with its backoff, and 5 s comes back when it recovers', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  let remaining = 999
  const blocked = { ...PR, author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED', statusCheckRollup: null }
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    const resetAt = new Date(Date.now() + 3_600_000).toISOString()
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, rateLimit: { remaining, resetAt }, repository: { n1319: blocked } } }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  await clock.settle()
  await clock.settle()
  const start = asked
  const at = async (ms: number) => (await clock.advance(ms), await clock.settle(), asked - start)
  expect(await at(5_000)).toBe(0)
  expect(await at(5_000)).toBe(1)
  // Nothing changed: the wait doubles to 20 s.
  expect(await at(10_000)).toBe(1)
  remaining = 4000
  expect(await at(10_000)).toBe(2)
  expect(await at(5_000)).toBe(3)
  expect(await at(5_000)).toBe(4)
})

test('a repo\'s turn asks a busy PR every 10 s and its settled neighbour every 5 min', async ($, on) => {
  const clock = mock.clock(on)
  const asked: string[] = []
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    const query = (JSON.parse(String(e.init?.stdin)) as { query: string }).query
    asked.push([1319, 1400].filter((n) => query.includes(`n${n}:`)).join(' '))
    // A new commit each time: the busy PR never looks unchanged, so its repo stays at 10 s.
    const busy = { ...PR, mergeStateStatus: 'UNKNOWN', updatedAt: new Date(clock.now()).toISOString() }
    const calm = { ...PR, number: 1400, url: 'https://github.com/acme/pos-api/pull/1400', reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', statusCheckRollup: null }
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: busy, n1400: calm } } }))
  })
  tracking(on, [1319, 1400])
  await $.ui.mount(bandEvent)
  await clock.settle()
  await clock.settle()
  expect(asked).toEqual(['1319 1400'])
  for (let i = 0; i < 29; i++) await clock.advance(10_000), await clock.settle()
  expect(asked.slice(1)).toEqual(Array(29).fill('1319'))
  await clock.advance(10_000)
  await clock.settle()
  expect(asked.at(-1)).toBe('1319 1400')
})

test('a number that never got an answer and keeps failing backs off with its repo', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: null } }, errors: [{ message: 'timeout', path: ['repository', 'n1319', 'statusCheckRollup'] }] }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  // A reply only feeds /lilypad track's list: pullywog draws it and asks GitHub on its own.
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  // 10 s, then 20 s, then 40 s: asked at 10 and 30 s within the first minute, not every 10 s.
  for (let i = 0; i < 6; i++) {
    await clock.advance(10_000)
    await $.ui.mount({ ...message('See [#1319](https://github.com/acme/pos-api/pull/1319).'), requestId: `req-${i}` })
    await clock.settle()
  }
  expect(asked).toBe(3)
})

const fails = (exitCode: number, stderr: string, stdout = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
// What a mounted drawing shows as plain text, in order.
const textsOf = async (ui: { findAll: (q: { type: string }) => Promise<{ text: string; props: Record<string, unknown> }[]> }) => (await ui.findAll({ type: 'Text' }))

test('without gh: a gray ? on every chip, checked again after 5 minutes', async ($, on) => {
  const clock = mock.clock(on)
  let installed = false
  const runs: string[][] = []
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    if (!installed) return fails(-1, 'spawn gh ENOENT')
    // The folder is no git repo, so the list stays the folder's.
    if (e.argv[1] === 'repo') return fails(1, 'no git remotes found\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE } } }))
  })
  // gh cannot name the folder's repo, so the list is the folder's.
  on('session.cwd', () => ({ value: '/work/shop' }))
  const store: Record<string, unknown> = { 'tracked.dir./work/shop': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1250 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  // gh is missing for every repo: the chip draws a gray ?.
  expect((await textsOf(band)).find((t) => String(t.text) === '? ')?.props.color).toBe('ansi256(8)')
  const chip = await band.find({ key: 'lilypad-select-acme/pos-api#1250' })
  expect(chip!.children.map(shown).join('')).toContain('? #1250')
  // Polls slow down to 5 minutes: nothing in the next 4 minutes.
  const before = runs.length
  await clock.advance(240_000)
  await clock.settle()
  expect(runs.length).toBe(before)
  // Installed and signed in: the next check, within 5 minutes, brings the dots back without a restart.
  installed = true
  await clock.advance(70_000)
  await clock.settle()
  await clock.settle()
  expect((await band.find({ key: 'lilypad-select-acme/pos-api#1250' }))!.children.map(shown).join('')).toContain('⬤ #1250')
})

test('signed out: a ? on every chip; an unreadable repo keeps its ?, other repos come back', async ($, on) => {
  const clock = mock.clock(on)
  let signedIn = false
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return signedIn ? fails(1, 'no git remotes found\n') : fails(4, 'To get started with GitHub CLI, please run:  gh auth login\n')
    if (e.argv[1] === 'auth') return signedIn ? ok('tok\n') : fails(1, 'no oauth token found for github.com\n')
    // Signed in later: the token read at the start found none, so queries go through gh until it is read again.
    if (signedIn) return ok(String(e.init?.stdin).includes('secret')
      ? '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND","path":["repository"],"message":"Could not resolve to a Repository with the name \'acme/secret\'."}]}'
      : JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }))
    return fails(4, 'To get started with GitHub CLI, please run:  gh auth login\n')
  })
  let direct = 0
  on('http.fetch', ($, e) => {
    direct++
    const body = String(e.init?.body)
    const text = body.includes('"secret\\"') || body.includes('secret')
      ? '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND","path":["repository"],"message":"Could not resolve to a Repository with the name \'acme/secret\'."}]}'
      : JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } })
    return { value: { status: 200, ok: true, headers: {}, text } }
  })
  on('session.cwd', () => ({ value: '/work/shop' }))
  const store: Record<string, unknown> = { 'tracked.dir./work/shop': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }, { repo: 'acme/secret', number: 5 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const band = await $.ui.mount({
    plugin: 'lilypad', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  const chipText = async (key: string) => (await band.find({ key }))!.children.map(shown).join('')
  expect(await chipText('lilypad-select-acme/pos-api#1319')).toContain('? #1319')
  expect(await chipText('lilypad-select-acme/secret#5')).toContain('? #5')
  // Signed in now: acme/pos-api works, acme/secret alone keeps a ? with its own card.
  signedIn = true
  await clock.advance(320_000)
  await clock.settle()
  await clock.settle()
  expect(await chipText('lilypad-select-acme/pos-api#1319')).toContain('⬤ #1319')
  expect(await chipText('lilypad-select-acme/secret#5')).toContain('? #5')
  // gh answered while the token waited; 5 minutes after the failed read it is read again and
  // the direct path takes over, still without a restart.
  const viaHttp = direct
  await clock.advance(310_000)
  await clock.settle()
  await clock.settle()
  expect(direct).toBeGreaterThan(viaHttp)
  expect(await chipText('lilypad-select-acme/pos-api#1319')).toContain('⬤ #1319')
  expect(await chipText('lilypad-select-acme/secret#5')).toContain('? #5')
})

// The help as the transcript shows it: colors dropped.
const bare = (s: string | undefined) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '')
const storeIn = (on: Parameters<typeof mock.clock>[0], store: Record<string, unknown> = {}) => {
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  return store
}

test('/lilypad track takes #N, owner/repo#N and a GitHub URL; bare, it lists the session\'s references; untrack stops', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1307: MERGED, n1250: ISSUE, n3: { ...ISSUE, number: 3, url: 'https://github.com/other/lib/issues/3' } } } }))
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  const store = storeIn(on)
  const run = async (command: string, args = '') => {
    const out = await $.command.run({ command: 'lilypad', args: `${command} ${args}` } as never)
    // The answer is for the person: the model never reads it.
    expect(out.isTextDisplayOnly).toBe(true)
    return bare(out.text)
  }

  expect(await run('track')).toBe('no PR references in this session yet: /lilypad track #1234')
  expect(await run('track', 'soon')).toBe('soon is no PR reference')
  expect(await run('track', '#0')).toBe('#0 is no PR reference')

  const reply = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319), then other/lib#3.'))
  await clock.settle()
  await clock.settle()
  // Newest first: the last reference of the reply leads. lilypad asks GitHub for tracked PRs only,
  // so no title yet.
  expect((await run('track')).split('\n')).toEqual(['newest first, /lilypad track one:', '  other/lib#3', '  acme/pos-api#1319'])
  // A later reply leads; an older one drawn again keeps its place, as in Pi's reply order.
  await $.ui.mount({ ...message('Then [#1307](https://github.com/acme/pos-api/pull/1307).'), requestId: 'msg-2' })
  await clock.settle()
  await reply.unmount()
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319), then other/lib#3.'))
  await clock.settle()
  expect((await run('track')).split('\n').slice(1).map((l) => l.trim().split(' ')[0])).toEqual(['acme/pos-api#1307', 'other/lib#3', 'acme/pos-api#1319'])

  expect(await run('track', '#1319')).toBe('tracking acme/pos-api#1319')
  await clock.settle()
  await clock.settle()
  // Tracked, it gets its title in the list.
  expect((await run('track')).split('\n')).toContain('  acme/pos-api#1319  fix: round VAT per line')
  expect(await run('track', 'other/lib#3')).toBe('tracking other/lib#3')
  expect(await run('track', 'https://github.com/acme/pos-api/pull/1307')).toBe('tracking acme/pos-api#1307')
  // Twice is once.
  expect(await run('track', '1319')).toBe('tracking acme/pos-api#1319')
  await clock.settle()
  const items = () => ((store['tracked.repo.acme/pos-api'] as { items: { repo: string; number: number }[] } | undefined)?.items ?? []).map((t) => `${t.repo}#${t.number}`)
  expect(items()).toEqual(['acme/pos-api#1319', 'other/lib#3', 'acme/pos-api#1307'])

  expect(await run('untrack', '#1319')).toBe('stopped tracking acme/pos-api#1319')
  expect(await run('untrack', 'nothing')).toBe('/lilypad untrack owner/repo#1234')
  await clock.settle()
  expect(items()).toEqual(['other/lib#3', 'acme/pos-api#1307'])
})

test('a bare /lilypad track lists the references of a turn\'s answer, also when no hook draws the reply down to lilypad', async ($, on) => {
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: {} } }))))
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  storeIn(on)
  on('turn.complete', () => ({ text: '' }))
  const list = async () => bare((await $.command.run({ command: 'lilypad', args: 'track' } as never)).text).split('\n')
  const end = (answer: string, extra: Record<string, unknown> = {}) => $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId: `t-${answer.length}`, reason: 'answer', ...extra } as never)
  await end('See [#1319](https://github.com/acme/pos-api/pull/1319), then other/lib#3.')
  expect(await list()).toEqual(['newest first, /lilypad track one:', '  other/lib#3', '  acme/pos-api#1319'])
  // A subagent's answer is no reply the person read.
  await end('Also acme/pos-api#1307.', { agentId: 'a-1' })
  expect(await list()).toEqual(['newest first, /lilypad track one:', '  other/lib#3', '  acme/pos-api#1319'])
})

test('one /lilypad command, with its subcommands in the argument hint', async ($, on) => {
  const specs: { name: string; argumentHint?: string; description: string }[] = []
  on('command.register', ($, e) => (specs.push(e as never), { value: { command: (e as { name: string }).name } }) as never)
  on('session.start', ($, e) => e as never)
  await $.session.start({ source: 'startup', cwd: '/work/pos-api' } as never)
  expect(specs.map((c) => c.name)).toEqual(['lilypad'])
  expect(specs[0]!.argumentHint).toBe('help | track [#1234] | untrack #1234')
})

test('/lilypad help is the help; an unknown subcommand gives one line of usage', async ($, on) => {
  on('process.run', () => fails(-1, 'spawn gh ENOENT'))
  on('session.cwd', () => ({ value: '/work/shop' }))
  storeIn(on)
  const help = bare((await $.command.run({ command: 'lilypad', args: 'help' } as never)).text)
  expect(help).toBe(bare((await $.command.run({ command: 'lilypad' } as never)).text))
  expect(help).toContain('track       /lilypad track owner/repo#1234 or a link · untrack the same')
  expect(help).toContain('            or click a pullywog chip in a reply')
  expect(bare((await $.command.run({ command: 'lilypad', args: 'trak #1' } as never)).text)).toBe('unknown: trak · /lilypad help | track [#1234] | untrack #1234')
})

test('/lilypad: the help within 75 columns, and the github line in each state', async ($, on) => {
  const clock = mock.clock(on)
  let mode: 'not-yet' | 'signed-out' | 'ok' = 'not-yet'
  on('process.run', ($, e) => {
    if (mode === 'signed-out') return fails(4, 'To get started with GitHub CLI, please run:  gh auth login\n')
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n3: { ...ISSUE, number: 3 } } } }))
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  storeIn(on)
  const help = async () => bare((await $.command.run({ command: 'lilypad' } as never)).text).split('\n')

  const first = await help()
  expect(first[0]).toMatch(/^(\d+\.\d+\.\d+ · )?your PRs above the prompt$/)
  expect(first.at(-1)).toBe('github      not checked yet')
  for (const line of first) expect([...line].length).toBeLessThanOrEqual(75)
  expect(first).toContain('band        ctrl+x tab: focus · ↑ ↓ pick · esc back')
  expect(first).toContain('fold        [-] above the band, or ctrl+x ctrl+a')
  // The dots in their states' colors, as the transcript draws them.
  const out = await $.command.run({ command: 'lilypad' } as never)
  expect(out.isTextDisplayOnly).toBe(true)
  expect(String(out.text)).toContain('\x1b[32m⬤\x1b[39m open · \x1b[90m⬤\x1b[39m draft · \x1b[35m⬤\x1b[39m merged · \x1b[31m⬤\x1b[39m closed')
  expect(first).toContain('            × failed · ? gh not set up')
  expect(first).toContain('            ⇡ green: ready to merge · ⇡ yellow: optional checks fail')
  expect(first).toContain('            ⇞ red: merge conflicts · all three on your own open PRs only')

  mode = 'ok'
  // The line counts the band's repos, which its timer asks on its own.
  await $.command.run({ command: 'lilypad', args: 'track #1319' } as never)
  await $.command.run({ command: 'lilypad', args: 'track other/lib#3' } as never)
  await clock.settle()
  await clock.settle()
  expect((await help()).at(-1)).toMatch(/^github {6}signed in · 2 repos · next check in \d+ s$/)

  mode = 'signed-out'
  await clock.advance(400_000)
  await clock.settle()
  await clock.settle()
  expect((await help()).at(-1)).toBe('github      signed out: run gh auth login')
})

test('/lilypad says when gh is missing', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', () => fails(-1, 'spawn gh ENOENT'))
  on('session.cwd', () => ({ value: '/work/shop' }))
  storeIn(on)
  await $.command.run({ command: 'lilypad', args: 'track acme/pos-api#1319' } as never)
  await clock.settle()
  await clock.settle()
  expect(bare((await $.command.run({ command: 'lilypad' } as never)).text).split('\n').at(-1)).toBe('github      gh not installed: https://cli.github.com, then gh auth login')
})

test('/lilypad says when GitHub\'s rate limit holds the checks', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return { value: { exitCode: 1, stdout: '', stderr: 'gh: API rate limit exceeded for user (HTTP 403)', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  storeIn(on)
  await $.command.run({ command: 'lilypad', args: 'track acme/pos-api#1319' } as never)
  await clock.settle()
  await clock.settle()
  expect(bare((await $.command.run({ command: 'lilypad' } as never)).text).split('\n').at(-1)).toMatch(/^github {6}rate limited: retrying at \d\d:\d\d$/)
})

test('/lilypad prints no color codes where the terminal takes none (NO_COLOR)', async ($, on) => {
  on('process.run', () => fails(-1, 'spawn gh ENOENT'))
  on('session.cwd', () => ({ value: '/work/shop' }))
  storeIn(on)
  const out = await $.command.run({ command: 'lilypad', presentation: { isColorless: true } } as never)
  expect(String(out.text)).not.toContain('\x1b[')
  expect(String(out.text)).toContain('⬤ open · ⬤ draft')
})

test('/lilypad: checks failing for another reason than access say so; an overdue check names no time', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return fails(1, 'HTTP 502')
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  storeIn(on)
  await $.command.run({ command: 'lilypad', args: 'track acme/pos-api#1319' } as never)
  await clock.settle()
  await clock.settle()
  expect(bare((await $.command.run({ command: 'lilypad' } as never)).text).split('\n').at(-1)).toMatch(/^github {6}no answer from GitHub yet: .*HTTP 502/)
})

test('a bare /lilypad track lists the 20 newest references, each cut to 75 columns', async ($, on) => {
  const clock = mock.clock(on)
  const long = { ...PR, title: 'a title far longer than any line of the help should ever let it run, on and on' }
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`n${i + 1}`, { ...long, number: i + 1 }])) } }))
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  storeIn(on)
  await $.ui.mount(message(Array.from({ length: 25 }, (_, i) => `acme/pos-api#${i + 1}`).join(', ')))
  // Tracked, a reference shows its title: the newest one's runs past the line.
  await $.command.run({ command: 'lilypad', args: 'track acme/pos-api#25' } as never)
  await clock.settle()
  await clock.settle()
  const lines = bare((await $.command.run({ command: 'lilypad', args: 'track' } as never)).text).split('\n').slice(1)
  expect(lines).toHaveLength(20)
  expect(lines[0]!.trim().startsWith('acme/pos-api#25 ')).toBe(true)
  for (const line of lines) expect([...line].length).toBeLessThanOrEqual(75)
  expect(lines[0]!.endsWith('…')).toBe(true)
})
