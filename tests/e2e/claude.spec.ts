// Drives real fullscreen Claude Code sessions. The first loads lilypad and pullywog: a plain click on
// a pullywog chip tracks the PR in lilypad's band, and the band's keys work on it. Then /lilypad, its
// help and its subcommands. The second loads pullywog first, so its reply hook sits above lilypad's:
// a bare /lilypad track still lists the reply's references, and a click still tracks. The third loads lilypad alone, without gh: the band's chips draw a ?.
// A fake model (model.ts) gives the replies, so no API key is needed. The references point at
// pullywog's own PRs, which `gh` reads. pullywog comes from PULLYWOG_DIR, or ../pullywog. Run from the
// repo root after `npm ci` with `npm run e2e:claude`. Each screen is saved as text in e2e-out/. Exit
// code 0 means every check passed.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { baseEnv, checkGh, ghSpy, pathWithoutGh, PULLYWOG, REPO, report, ROOT, scratch, sleep, Terminal } from './kit.ts'
import { startModel } from './model.ts'
import { A, B, C, checkBand, chipAt, click } from './claude-band.ts'

const ROWS = 50, COLS = 170
const KEY = 'sk-ant-e2e-fake-key-0000000000000000'

if (!existsSync(join(PULLYWOG, '.claude-plugin', 'plugin.json'))) {
  console.log(`no pullywog at ${PULLYWOG}: set PULLYWOG_DIR`)
  process.exit(1)
}

const reply = [
  `**PR [#${A}](https://github.com/${REPO}/pull/${A}) fixed** the issue [#${B}](https://github.com/${REPO}/pull/${B}).`,
  `Merged in [#${C}](https://github.com/${REPO}/pull/${C}).`,
].join('\n\n')
const model = await startModel({ LILYPAD_E2E_REPLY: reply }, 'model-claude.log')

// A fresh config folder: no onboarding, the folder trusted, the fake key accepted, no keybindings.
const config = scratch('claude')
writeFileSync(join(config, '.claude.json'), JSON.stringify({
  hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
  projects: { [ROOT.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true }, [ROOT]: { hasTrustDialogAccepted: true } },
}))
const env = {
  ...baseEnv(), CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: model, ANTHROPIC_API_KEY: KEY,
  CLAUDE_CODE_NO_FLICKER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
  // Links draw as in Windows Terminal, which takes OSC 8.
  WT_SESSION: 'e2e', TERM_PROGRAM: 'WindowsTerminal',
}

const spy = ghSpy(env, 'claude-')
const term = new Terminal(['claude', '--plugin-dir', ROOT, '--plugin-dir', PULLYWOG], ROOT, spy.env, ROWS, COLS)
const checks: Record<string, boolean> = {}

async function command(t: Terminal, text: string): Promise<void> {
  await t.send(text)
  await sleep(500)
  t.write('\r')
}

try {
  if (!await term.wait(t => t.includes('❯'), 60, 'start')) process.exit(1)
  await sleep(3000)
  // Answer any first-run question the config did not settle: trust, the key, the theme.
  for (let i = 0; i < 3; i++) {
    const low = term.text().toLowerCase()
    if (low.includes('trust') || low.includes('api key') || low.includes('theme')) {
      term.write('\r')
      await sleep(2000)
    }
  }
  await command(term, 'LILYPAD_E2E_REPLY')
  await term.wait(t => t.includes(`#${A}`) && t.includes('⬤'), 120, 'reply')
  await sleep(8000) // pullywog's gh lookup and the redraw
  term.dump('1-reply')
  const pos = term.find(`⬤ #${A}`)
  console.log('pullywog chip at', pos)
  checks['pullywog draws its chip'] = pos !== null
  checks['no band before a click'] = !term.text().includes('tracked prs')
  if (!pos) report(checks)

  // The handoff: a plain click on pullywog's chip lands in lilypad's band; then its keys.
  await checkBand(term, checks, pos![0] + 3, pos![1])

  // /lilypad prints the help with the live GitHub line; its subcommands track and untrack.
  await command(term, '/lilypad')
  checks['/lilypad help'] = await term.wait(t => /lilypad: \d+\.\d+\.\d+ · your PRs above the prompt/.test(t) && t.includes('ctrl+x tab: focus') && t.includes('or click a pullywog chip in a reply') && t.includes('a approve (twice) · r request changes · f re-run failed') && /github +(signed in · \d+ repos?( · next check in \d+ s)?|not checked yet) *$/m.test(t), 30, 'help')
  term.dump('help')
  // Each mark in its state's palette color: green open, gray draft, magenta merged, red closed.
  const marks = term.find('marks       ⬤')
  const fgs = marks ? [12, 21, 31, 42].map((dx) => term.cell(marks[0] - 1 + dx, marks[1] - 1).fg) : []
  checks['/lilypad marks in state colors'] = fgs.join() === 'p2,p8,p5,p1'
  await command(term, '/lilypad track')
  checks['/lilypad track lists the replies\' references'] = await term.wait(t => t.includes('newest first, /lilypad track one:') && t.includes(`${REPO}#${C}`), 30, 'track-list')
  await command(term, '/lilypad trak')
  checks['/lilypad with a bad subcommand'] = await term.wait(t => t.includes('unknown: trak · /lilypad help | track [#1234] | untrack #1234'), 30, 'unknown')
  await command(term, `/lilypad track ${REPO}#${B}`)
  checks['/lilypad track owner/repo#N'] = await term.wait(t => t.includes(`tracking ${REPO}#${B}`) && chipAt(term, B) !== null, 30, 'track')
  await command(term, `/lilypad untrack ${REPO}#${B}`)
  checks['/lilypad untrack owner/repo#N'] = await term.wait(t => t.includes(`stopped tracking ${REPO}#${B}`) && !t.includes('tracked prs'), 30, 'untrack')
} finally {
  await term.stop()
}

// pullywog first: its hook answers the reply without passing it down, so lilypad hears the
// reply's references at the end of the turn alone.
const reversed = new Terminal(['claude', '--plugin-dir', PULLYWOG, '--plugin-dir', ROOT], ROOT, spy.env, ROWS, COLS, 'reversed-')
try {
  if (await reversed.wait(t => t.includes('❯'), 60, 'start')) {
    await sleep(3000)
    await command(reversed, 'LILYPAD_E2E_REPLY')
    await reversed.wait(t => t.includes(`#${A}`) && t.includes('⬤'), 120, 'reply')
    await sleep(8000)
    reversed.dump('1-reply')
    await command(reversed, '/lilypad track')
    checks['pullywog first: /lilypad track lists the reply\'s references'] = await reversed.wait(t => t.includes('newest first, /lilypad track one:') && t.includes(`${REPO}#${C}`) && t.includes(`${REPO}#${A}`), 30, 'track-list')
    const at = reversed.find(`⬤ #${A}`)
    if (at) click(reversed, at[0] + 3, at[1])
    checks['pullywog first: a click on a chip tracks it'] = at !== null && await reversed.wait(() => chipAt(reversed, A) !== null, 30, 'click')
    await command(reversed, `/lilypad untrack ${REPO}#${A}`)
    await reversed.wait(t => !t.includes('tracked prs'), 20, 'untrack')
  } else checks['pullywog first: starts'] = false
} finally {
  await reversed.stop()
}

checkGh(checks, spy.calls())

// lilypad alone, without gh: /lilypad track still tracks, and the chip draws a gray ?.
const noGh = pathWithoutGh(env)
if (noGh) {
  const bare = new Terminal(['claude', '--plugin-dir', ROOT], ROOT, { ...env, PATH: noGh }, ROWS, COLS, 'no-gh-')
  try {
    await bare.wait(t => t.includes('❯'), 60, 'start')
    await sleep(3000)
    await command(bare, `/lilypad track ${REPO}#${A}`)
    checks['no gh: a gray ? on the chip'] = await bare.wait(t => t.includes('tracked prs') && t.includes(`? #${A}`), 60, 'chip')
    await command(bare, '/lilypad')
    checks['no gh: the help says so'] = await bare.wait(t => t.includes('gh not installed: https://cli.github.com, then gh auth login'), 30, 'help')
    await command(bare, `/lilypad untrack ${REPO}#${A}`)
    await bare.wait(t => !t.includes('tracked prs'), 20, 'untrack')
  } finally {
    await bare.stop()
  }
}
report(checks)
