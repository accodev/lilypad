// Drives real Pi sessions. The first loads lilypad and pullywog: /lilypad tracks a PR in the band, a
// plain click on a pullywog chip tracks another, and the band's keys work on them. The second loads
// lilypad alone, without gh: the band's chips draw a ?.
// A fake model (model.ts) gives the reply through a custom provider, so no API key is needed. The
// references point at pullywog's own PRs, which `gh` reads. pullywog comes from PULLYWOG_DIR, or
// ../pullywog, after `npm ci` there. Run from the repo root after `npm ci` with `npm run e2e:pi`.
// Each screen is saved as text in e2e-out/. Exit code 0 means every check passed.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { baseEnv, checkGh, ghSpy, pathWithoutGh, copied, PULLYWOG, REPO, report, ROOT, scratch, sleep, Terminal } from './kit.ts'
import { startModel } from './model.ts'

const ROWS = 45, COLS = 140
const A = 30, B = 32 // merged PRs of pullywog that stay put

if (!existsSync(join(PULLYWOG, 'pi', 'index.ts'))) {
  console.log(`no pullywog at ${PULLYWOG}: set PULLYWOG_DIR`)
  process.exit(1)
}

const link = (n: number) => `[#${n}](https://github.com/${REPO}/pull/${n})`
const model = await startModel({ LILYPAD_E2E_REPLY: `PR ${link(A)} fixed issue ${link(B)}, see forum post #1.` }, 'model-pi.log')

// A fresh agent folder: the fake model as the only provider, and its own tracked list.
const agent = scratch('pi')
writeFileSync(join(agent, 'models.json'), JSON.stringify({
  providers: { fake: { baseUrl: model, api: 'anthropic-messages', apiKey: 'fake', models: [{ id: 'fake-model' }] } },
}))
// radiusIntroShown: Pi 1.9 plays a Radius intro on the first fullscreen start, and its
// sign-in prompt takes the keys the run sends.
writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model', tuiMode: 'fullscreen', radiusIntroShown: true }))
const env = { ...baseEnv(), PI_CODING_AGENT_DIR: agent }

// npm run puts the repo's node_modules/.bin first in PATH, so a bare `pi` runs the devDependency.
// CI sets E2E_PI to the build pinned in .github/tools/test, which a Dependabot bump leaves alone.
const spy = ghSpy(env, 'pi-')
const term = new Terminal([process.env.E2E_PI ?? 'pi', '-ne', '-e', join(ROOT, 'pi', 'index.ts'), '-e', join(PULLYWOG, 'pi', 'index.ts'), '--no-session'], ROOT, spy.env, ROWS, COLS, 'pi-')
const checks: Record<string, boolean> = {}

function bandChip(n: number): [number, number] | null {
  const lines = term.lines()
  // Band rows come after the dotted top line and start one cell in, then the marker cell.
  const top = lines.findIndex(l => l.includes('┈┈ tracked prs · '))
  if (top < 0) return null
  for (let row = top + 1; row < lines.length; row++) {
    const line = lines[row]
    if (line.includes(`⬤ #${n} `) && /^ [ ▎]⬤ #/.test(line)) return [line.indexOf(`#${n}`) + 2, row + 1]
  }
  return null
}

function selected(): number | null {
  for (const n of [A, B]) {
    const at = bandChip(n)
    if (at && term.lines()[at[1] - 1][at[0] - 2 - 3] === '▎') return n // a ▎ three cells before the #
  }
  return null
}

// The first Enter takes the completion menu's entry, the second runs the command. With no menu the
// first runs it, and the second sends an empty editor, which Pi ignores.
async function command(text: string): Promise<void> {
  await term.send(text)
  await sleep(500)
  term.write('\r')
  await sleep(500)
  term.write('\r')
  await sleep(1000)
}

const untrack = (n: number) => command(`/lilypad untrack ${REPO}#${n}`)

try {
  await sleep(8000)
  await command(`/lilypad track ${REPO}#${A}`)
  checks['band'] = await term.wait(t => t.includes('tracked prs') && t.includes(`#${A}`), 40, 'band')
  checks['/lilypad track says what it tracks'] = await term.wait(t => t.includes(`tracking ${REPO}#${A}`), 20, 'track-said')
  // The chip loads its title from GitHub: more than the number shows.
  checks['chip loaded'] = await term.wait(t => t.split('\n').some(l => /^ [ ▎]⬤ #/.test(l) && l.includes(`⬤ #${A} `)), 40, 'chip')

  await command('/lilypad trak')
  checks['/lilypad with a bad subcommand'] = await term.wait(t => t.includes('unknown: trak · /lilypad help | track [#1234] | untrack #1234'), 20, 'unknown')
  await command('/lilypad help')
  checks['/lilypad help'] = await term.wait(t => /lilypad \d+\.\d+\.\d+ · your PRs above the prompt/.test(t) && t.includes('alt+a: focus') && t.includes('or click a pullywog chip in a reply') && t.includes('a approve (twice) · r request changes · f re-run failed') && /github +signed in · \d+ repos?( · next check in \d+ s)? *$/m.test(t), 20, 'help')
  term.dump('help')
  // Each mark in its state's palette color: green open, gray draft, magenta merged, red closed.
  const marks = term.find('marks       ⬤')
  const fgs = marks ? [12, 21, 31, 42].map((dx) => term.cell(marks[0] - 1 + dx, marks[1] - 1).fg) : []
  checks['/lilypad marks in state colors'] = fgs.join() === 'p2,p8,p5,p1'

  await term.send('LILYPAD_E2E_REPLY')
  await sleep(500)
  term.write('\r')
  // pullywog draws the reply's references as chips.
  checks['pullywog chips'] = await term.wait(t => t.split('\n').some(l => l.includes(`⬤ #${A}`) && l.includes(`⬤ #${B}`) && l.includes('fixed')), 60, 'dots')
  term.dump('reply')
  // The handoff: a plain click on pullywog's chip lands in lilypad's band.
  const at = term.lines().map((l, i) => [l.indexOf(`⬤ #${B}`), i] as const).find(([x, i]) => x >= 0 && term.lines()[i].includes('fixed'))
  if (at) {
    const x = at[0] + 4, y = at[1] + 1
    checks['no chip for #B before the click'] = bandChip(B) === null
    term.write(`\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`)
    checks['a click on a pullywog chip tracks it in the band'] = await term.wait(() => bandChip(B) !== null, 20, 'click')
    // Only the command says what it tracked: a click is silent, as in Claude Code.
    checks['a click tracks silently'] = !term.text().includes(`tracking ${REPO}#${B}`)
  } else {
    checks['a click on a pullywog chip tracks it in the band'] = false
  }

  // Alt+A gives the band the keyboard: ↓ moves the selection, c copies, x removes, Esc goes back.
  term.write('\x1ba')
  checks['keys'] = await term.wait(t => t.includes('x: remove') && t.includes('esc: back') && !t.includes('x: x'), 15, 'keys')
  const before = selected()
  let after = before
  // ↓ stops at the last chip, ↑ at the first: whichever can move, moves.
  for (const key of ['\x1b[B', '\x1b[A']) {
    term.write(key)
    await sleep(1000)
    after = selected()
    if (after !== before) break
  }
  term.dump('arrow')
  console.log('selected after Alt+A:', before, 'after an arrow:', after)
  checks['arrows move the selection'] = before !== null && after !== null && before !== after
  term.write('c')
  await sleep(4000)
  checks[process.platform === 'win32' ? 'c copies a rich-text link' : 'c copies'] = copied(term, after)
  term.write('x')
  await sleep(2000)
  term.dump('removed')
  checks['x removes the selected chip'] = after !== null && bandChip(after) === null && bandChip(after === B ? A : B) !== null
  // Esc while a PR is still selected: the keys leave the bottom line's esc, the PR stays selected
  // on it, and the editor takes typing again.
  term.write('\x1b[B')
  const reselected = await term.wait(t => t.includes('esc: back') && selected() !== null, 10, 'reselect')
  term.write('\x1b')
  const back = await term.wait(t => !t.includes('esc: back') && t.includes('x: remove'), 15, 'back')
  term.write('zqz')
  const typed = await term.wait(t => t.includes('zqz'), 10, 'typed')
  term.write('\x7f\x7f\x7f')
  await sleep(500)
  term.dump('back')
  checks['esc goes back'] = reselected && back && typed

  for (const n of [A, B]) if (bandChip(n)) await untrack(n)
  checks['untracked'] = await term.wait(t => !t.includes('tracked prs'), 20, 'untracked')
  checks['/lilypad untrack says what it stopped'] = term.text().includes(`stopped tracking ${REPO}#`)
} finally {
  await term.stop()
}

checkGh(checks, spy.calls())

// lilypad alone, without gh: /lilypad track still tracks, and the chip draws a gray ?.
const noGh = pathWithoutGh(env)
if (noGh) {
  const bare = new Terminal([process.env.E2E_PI ?? 'pi', '-ne', '-e', join(ROOT, 'pi', 'index.ts'), '--no-session'], ROOT, { ...env, PATH: noGh }, ROWS, COLS, 'pi-no-gh-')
  const run = async (text: string) => { await bare.send(text); await sleep(500); bare.write('\r'); await sleep(500); bare.write('\r'); await sleep(1000) }
  try {
    await sleep(8000)
    await run(`/lilypad track ${REPO}#${A}`)
    checks['no gh: a gray ? on the chip'] = await bare.wait(t => t.includes('tracked prs') && t.includes(`? #${A}`), 60, 'chip')
    await run('/lilypad help')
    checks['no gh: the help says so'] = await bare.wait(t => t.includes('gh not installed: https://cli.github.com, then gh auth login'), 30, 'help')
    await run(`/lilypad untrack ${REPO}#${A}`)
  } finally {
    await bare.stop()
  }
}
report(checks)
