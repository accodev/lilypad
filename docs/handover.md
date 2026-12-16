# Handover: lilypad

lilypad 1.0.0 is the band of tracked PRs, split out of pullywog 3.1.0. pullywog 4.0.0 keeps the chips, the hover cards and the model note; lilypad keeps the band, its keys, the polling tiers, the quota guard, rate-limit parking, the gh setup state and the tracked lists. The design history before the split is in pullywog's `docs/handover.md`.

## Why two mods

The chips are useful without a band, and the band polls GitHub every few seconds for your own PRs. Users who want only the chips no longer pay for the polling.

## The click handoff

A plain click on a pullywog chip tracks the PR in lilypad's band. Neither mod imports the other.

- Claude Code: pullywog writes its own state value `{ plugin: 'pullywog', key: 'track' }` as `{ repo, number, at }`. `at` makes two clicks on the same chip two writes. lilypad hooks `state.set` for that key. A plugin may write only its own values, but any plugin can hook them, with no dependency between the two. Tested on Claude Code 2.1.327 and 2.1.348 with two throwaway plugins before the split.
- Pi: pullywog emits `pullywog:track` `{ repo, number }` on `pi.events`; lilypad listens.
- Without lilypad a click does nothing. Without pullywog, `/lilypad track` is the only way in.

## Not carried over

- pullywog 3's tracked lists: lilypad starts empty, by choice: a reset, not a migration. In Claude Code the store keys (`tracked.repo.*`, `tracked.dir.*`, `tracked.<session id>`) live per plugin, so lilypad cannot see pullywog's. In Pi the file is now `lilypad.json`.
- The `trackedBand` setting: installing lilypad is the switch now.

## Open

- A bare `/lilypad track` lists the references in this session's replies. Those that are not tracked show without a title, since lilypad no longer fetches them for the card.
- The e2e workflow checks out pullywog's `main`, so a change to the handoff value needs pullywog merged first.
