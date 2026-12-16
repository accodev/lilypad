// pullywog's contract, as far as lilypad reads it: the value a plain click on a pullywog chip
// writes. Here for type checking only; plugin.json names no "types", since lilypad adds nothing to
// `$`, and it loads with or without pullywog.
declare module 'claude-code' {
  interface PluginState {
    pullywog: { track: { repo: string; number: number; at: number } }
  }
}
export {}
