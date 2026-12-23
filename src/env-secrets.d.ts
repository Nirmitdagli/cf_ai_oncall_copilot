// Optional secrets. Set with `npx wrangler secret put ROOM_KEY` (or in .dev.vars locally).
// They are not in wrangler.jsonc, so `wrangler types` cannot generate them; this file
// merges them into the generated Env interface.
interface Env {
  /** When set, every room connection must pass ?key=<ROOM_KEY>. */
  ROOM_KEY?: string;
}
