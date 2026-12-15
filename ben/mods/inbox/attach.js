// Files for the message box: pasted (a clipboard image, or copied files) or dropped. They go
// to the agent the way its CLI reads them: as file paths in the message (Claude Code turns an
// image path into an image). An agent on another machine gets a copy there first (`hc put`).
// Pasted images are kept in data/chat-attach until the person sends or removes them.

import { exec, hc, appHome } from "herdr";
import * as fs from "fs/promises";

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i;
const base = (p) => String(p).split("/").filter(Boolean).pop() ?? p;
export const isImage = (p) => IMAGE.test(p);

// The clipboard's files or image (macOS via AppKit JXA, Linux via wl-paste on Wayland or xclip on X11).
// Returns [{ path, name, image, temp }] or [].
const MAC_PASTE = `
ObjC.import("AppKit");
ObjC.import("Foundation");
const dir = $.NSProcessInfo.processInfo.environment.objectForKey("HERDR_PASTE_DIR").js;
const name = $.NSProcessInfo.processInfo.environment.objectForKey("HERDR_PASTE_NAME").js;
const pb = $.NSPasteboard.generalPasteboard;
const urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
if (urls && urls.count > 0) {
  const out = [];
  for (let i = 0; i < urls.count; i++) {
    const u = urls.objectAtIndex(i);
    if (u && u.isFileURL) out.push("FILE\\t" + u.path.js);
  }
  out.join("\\n");
} else {
  let data = pb.dataForType($.NSPasteboardTypePNG);
  if (!data || data.isNil()) {
    const tiff = pb.dataForType($.NSPasteboardTypeTIFF);
    if (tiff && !tiff.isNil()) {
      const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
      if (rep && !rep.isNil()) data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    }
  }
  if (data && !data.isNil() && data.length > 0) {
    const dest = dir + "/" + name;
    $.NSFileManager.defaultManager.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(dir, true, $(), $());
    if (data.writeToFileAtomically(dest, true)) "IMG\\t" + dest;
    else "";
  } else {
    "";
  }
}
`;

// The Linux clipboard's text ("" when it holds none).
export async function clipboardText() {
  const r = await exec("sh", ["-c", 'if [ -n "$WAYLAND_DISPLAY" ]; then wl-paste -n; else DISPLAY="${DISPLAY:-:0}" xclip -selection clipboard -t UTF8_STRING -o || DISPLAY="${DISPLAY:-:0}" xclip -selection clipboard -o; fi 2>/dev/null']);
  return r?.stdout ?? "";
}

export async function fromClipboard() {
  const dir = `${appHome()}/data/chat-attach`;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  // macOS: built-in osascript (AppKit NSPasteboard) handles screenshots, copied images, and Finder files.
  const isMac = (await exec("uname", ["-s"]).catch(() => null))?.stdout?.trim() === "Darwin";
  if (isMac) {
    const name = `pasted-${stamp}.png`;
    const r = await exec("sh", ["-c", 'HERDR_PASTE_DIR="$1" HERDR_PASTE_NAME="$2" osascript -l JavaScript -e "$3" 2>/dev/null', "x", dir, name, MAC_PASTE]).catch(() => null);
    const lines = (r?.stdout ?? "").split(/\r?\n/).filter(Boolean);
    const filePaths = lines.filter((l) => l.startsWith("FILE\t")).map((l) => l.slice(5));
    if (filePaths.length) return paths(filePaths);
    const img = lines.find((l) => l.startsWith("IMG\t"))?.slice(4);
    if (img) return [{ path: img, name, image: true, temp: true }];
    return [];
  }
  // Wayland has wl-paste; X11 (no WAYLAND_DISPLAY) reads the clipboard with xclip, on :0 when DISPLAY is unset.
  // Mods see no environment, so the shell picks the tool.
  const list = 'if [ -n "$WAYLAND_DISPLAY" ]; then wl-paste --list-types; else DISPLAY="${DISPLAY:-:0}" xclip -selection clipboard -t TARGETS -o; fi 2>/dev/null';
  const get = '{ if [ -n "$WAYLAND_DISPLAY" ]; then wl-paste -n -t "$2"; else DISPLAY="${DISPLAY:-:0}" xclip -selection clipboard -t "$2" -o; fi; }';
  const types = (await exec("sh", ["-c", list]).catch(() => null))?.stdout?.split("\n").map((t) => t.trim()) ?? [];
  if (types.includes("text/uri-list")) {
    const r = await exec("sh", ["-c", `${get} 2>/dev/null`, "x", "", "text/uri-list"]);
    return paths(r.stdout.split(/\r?\n/).filter((l) => l.startsWith("file://")).map((l) => decodeURIComponent(l.slice(7))));
  }
  const type = types.find((t) => /^image\/(png|jpeg|gif|webp|bmp)$/.test(t));
  if (!type) return [];
  const name = `pasted-${stamp}.${type.split("/")[1].replace("jpeg", "jpg")}`;
  const r = await exec("sh", ["-c", `mkdir -p "$1" && ${get} > "$1/$3" && [ -s "$1/$3" ] && echo ok`, "x", dir, type, name]);
  return r.stdout.trim() === "ok" ? [{ path: `${dir}/${name}`, name, image: true, temp: true }] : [];
}

// Dropped or pasted file paths as attachments.
export const paths = (list) => list.filter(Boolean).map((p) => ({ path: p, name: base(p), image: isImage(p), temp: false }));

// The message's file lines: each file's path where the agent is. For another machine, a copy
// lands beside the agent's terminal.
export async function deliver(files, addr, machine) {
  const out = [];
  for (const f of files) {
    if (!machine) { out.push(f.path); continue; }
    const r = await hc(["put", addr, f.path, "--json"]);
    let landed = null;
    try { landed = JSON.parse(r.stdout || "{}").path ?? null; } catch { landed = r.stdout.trim() || null; }
    if (r.code !== 0 || !landed) throw new Error(`${f.name} didn't reach ${machine}: ${(r.stderr || r.stdout).trim()}`);
    out.push(landed);
  }
  return out;
}

// A pasted image removed before sending goes. Sent ones stay a day (the agent may read them
// later), then go.
export function drop(f) {
  if (f.temp && f.path.startsWith(`${appHome()}/data/chat-attach/`)) exec("rm", ["-f", f.path]);
}
export function prune() {
  exec("sh", ["-c", 'find "$1" -name "pasted-*" -mmin +1440 -delete 2>/dev/null; true', "x", `${appHome()}/data/chat-attach`]);
}

// Images shown in the chat (thumbnails, the viewer): `image()` loads from the app's folder, so
// each one is linked (or copied, or fetched from `machine` via `hc exec`) into data/chat-attach/view,
// with its pixel size for fitting. FFmpeg 6 rejects a space separator, so ffprobe prints WxH. Resolves { <path>: { rel, w, h } } for the ones that exist.
const VIEW = `
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
d="$1"; m="$2"; shift 2; mkdir -p "$d"
for p in "$@"; do
  case "$p" in "~/"*) lp="$HOME/\${p#~/}" ;; *) lp="$p" ;; esac
  n=$(printf '%s' "$m:$p" | cksum | cut -d' ' -f1)-$(printf '%s' "\${p##*/}" | tr -c 'A-Za-z0-9._-' '_')
  if [ -f "$lp" ]; then
    [ -f "$d/$n" ] || ln -f "$lp" "$d/$n" 2>/dev/null || cp "$lp" "$d/$n" 2>/dev/null || continue
  elif [ -n "$m" ]; then
    if [ ! -s "$d/$n" ]; then
      if hc exec --on "$m" -- sh -c 'case "$1" in "~/"*) f="$HOME/\${1#~/}" ;; *) f="$1" ;; esac; [ -f "$f" ] && base64 "$f"' x "$p" > "$d/$n.b64" 2>/dev/null && [ -s "$d/$n.b64" ]; then
        (base64 -D < "$d/$n.b64" 2>/dev/null || base64 -d < "$d/$n.b64" 2>/dev/null) > "$d/$n.tmp" && [ -s "$d/$n.tmp" ] && mv "$d/$n.tmp" "$d/$n" || rm -f "$d/$n.tmp"
      fi
      rm -f "$d/$n.b64"
      [ -s "$d/$n" ] || continue
    fi
  else
    continue
  fi
  s=$(magick identify -format '%w %h' "$d/$n[0]" 2>/dev/null) || { s=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x "$d/$n" 2>/dev/null) && s=$(printf '%s' "$s" | tr x ' ') && [ -n "$s" ]; } || s=$(sips -g pixelWidth -g pixelHeight "$d/$n" 2>/dev/null | awk '/pixelWidth/{w=$2}/pixelHeight/{h=$2}END{if(w&&h)print w,h}')
  [ -n "$s" ] || continue
  printf '%s\\t%s\\t%s\\n' "$p" "$n" "$s"
done
true`;
export async function viewable(list, machine = null) {
  const dir = `${appHome()}/data/chat-attach/view`;
  const r = await exec("sh", ["-c", VIEW, "view", dir, machine ?? "", ...list]).catch(() => null);
  const out = {};
  for (const line of (r?.stdout ?? "").split("\n")) {
    const [p, n, size] = line.split("\t");
    const [w, h] = (size ?? "").split(" ").map(Number);
    if (p && n && w && h) out[p] = { rel: `data/chat-attach/view/${n}`, w, h };
  }
  return out;
}

// A w×h image covering a size×size square: its drawn size and offset (the middle shows).
export function cover(w, h, size) {
  const k = size / Math.min(w, h);
  const dw = Math.round(w * k), dh = Math.round(h * k);
  return { w: dw, h: dh, left: Math.round((size - dw) / 2), top: Math.round((size - dh) / 2) };
}

// A big paste kept as a text file (sent by path like other files): data/chat-attach, named
// after its first line.
export async function textFile(text) {
  const first = String(text).split("\n").find((l) => l.trim())?.trim() ?? "pasted text";
  const slug = first.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "pasted-text";
  const name = `pasted-${Date.now().toString(36)}-${slug}.txt`;
  const path = `${appHome()}/data/chat-attach/${name}`;
  try {
    await exec("mkdir", ["-p", `${appHome()}/data/chat-attach`]);
    await fs.writeFile(path, text);
  } catch { return null; }
  return { path, name: first.length > 40 ? first.slice(0, 39) + "…" : first, image: false, text: true, temp: true };
}
