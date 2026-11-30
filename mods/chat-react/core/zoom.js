// Shared core: the source is core/zoom.js; bin/sync-shared copies it into the mods that use it. Edit it here.
// Herdr reports event positions and on_size_change sizes in window px. Layouts are written in px at zoom 1,
// and the app scales them by settings().zoom. A mod that mixes the two must convert first.
// Plain JS: no herdr, node or DOM.

// The zoom in settings.json, or 1 when unset or not a positive number.
export function zoomOf(settings) {
  const z = Number(settings?.zoom);
  return Number.isFinite(z) && z > 0 ? z : 1;
}

// Window px as layout px. Anything that isn't a number passes through.
export function layoutPx(px, zoom = 1) {
  return typeof px === "number" && Number.isFinite(px) ? px / zoom : px;
}

// A position ({ x, y }) in window px as layout px.
export function layoutPoint(p, zoom = 1) {
  return p && { ...p, x: layoutPx(p.x, zoom), y: layoutPx(p.y, zoom) };
}

// A size ({ width, height }) in window px as layout px.
export function layoutSize(s, zoom = 1) {
  return s && { ...s, width: layoutPx(s.width, zoom), height: layoutPx(s.height, zoom) };
}
