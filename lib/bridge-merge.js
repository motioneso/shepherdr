// The window's own space icons, kept when the shared document can't hold them.
// A machine the host doesn't link has no name there, so its own spaces' icons never make it into the
// document. Pulling the document back over the window would erase them (the Home icon reset).
// Shared: the source is lib/bridge-merge.js; bin/sync-shared copies it into each mod in lib/COPIES.
// Edit lib/bridge-merge.js, never a mod's copy, then run bin/sync-shared.

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

/**
 * The document's "spaces-chat" value plus this window's own icons it lacks.
 * An icon is kept when its space id has no "/" (a space on this machine), the document has no icon for it,
 * and the document never had one (seen: the last document value that matched). A deletion made on the web
 * had an icon in the document first, so it is not kept.
 */
export function withOwnIcons(here, there, seen) {
  if (!isObj(here) || !isObj(here.icons) || !isObj(there)) return there;
  const have = isObj(there.icons) ? there.icons : {};
  const before = isObj(seen?.icons) ? seen.icons : {};
  const extra = {};
  for (const [id, emoji] of Object.entries(here.icons)) {
    if (!id.includes("/") && emoji && !(id in have) && !(id in before)) extra[id] = emoji;
  }
  return Object.keys(extra).length ? { ...there, icons: { ...have, ...extra } } : there;
}
