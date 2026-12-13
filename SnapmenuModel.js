.pragma library

// Pure logic for snapmenu: the menu/history/settings row lists, capture-helper
// output parsing, shell.json settings lookup, and small formatting helpers.
// Nothing here touches QML so it can be unit tested with plain node
// (tests/model.test.mjs).

var PLUGIN_ID = "io.github.analytically.snapmenu"
var VERSION = "0.6.0"

// Every glyph below is verified present in JetBrainsMono Nerd Font, and the
// ones Omarchy already uses for capture (0xF030, 0xF03D, 0xF0D11, 0xEA74,
// 0xE615) are the exact codepoints from Omarchy's own menu definition, so the
// plugin renders the same icons as the rest of the desktop.
//
// They are written as numbers on purpose: \uXXXX takes exactly four hex digits,
// and most of the Nerd Font private-use area lives above U+FFFF, where a bare
// \uF0101 would silently parse as \uF010 followed by "1".
var ICON_CODEPOINTS = {
  regionOrWindow: 0xF0101, // md-camera_enhance
  area: 0xF019F, // md-crop_free
  previous: 0xF0450, // md-refresh: a circle with an arrow back to it
  fullscreen: 0xF0379, // md-monitor (the bar icon carries the camera badge now)
  window: 0xF05B2, // md-window_restore
  timer: 0xF051B, // md-timer_outline
  record: 0xF03D, // fa-video_camera (Omarchy's screenrecord glyph)
  open: 0xF115, // fa-folder_open_o
  author: 0xF0004, // md-account, for the author row
  github: 0xF02A4, // md-github, for the link out
  clipboard: 0xF07F, // fa-clipboard_alt
  history: 0xF02DA, // md-history
  settings: 0xE615, // seti-config (Omarchy's setup glyph)
  about: 0xEA74, // cod-info (Omarchy's about glyph)
  copy: 0xF018F, // md-content_copy
  annotate: 0xF03EB, // md-pencil
  share: 0xF50E, // oct-share
  reveal: 0xF115, // fa-folder_open_o
  remove: 0xF0A79, // md-trash_can
  image: 0xF02E9, // md-image
  download: 0xF019, // fa-download
  eye: 0xF0208, // md-eye
  back: 0xF054C, // md-undo
  toggleOn: 0xF0132, // md-checkbox_marked
  toggleOff: 0xF0131, // md-checkbox_blank_outline
  // The bar icon is the screenshot glyph itself — a monitor with a camera badge
  // (md-monitor_screenshot) — rather than a generic camera: it says what the
  // plugin does at a glance. The states carry their own shapes: a camera with a
  // timer badge for an armed self-timer, and Omarchy's own record dot (U+F0EC2,
  // from its screen-recording indicator) for a recording in progress.
  camera: 0xF0E51, // md-monitor_screenshot
  cursor: 0xF245, // fa-mouse_pointer
  close: 0xF0156, // md-close
  chevronLeft: 0xF0141, // md-chevron_left
  chevronRight: 0xF0142, // md-chevron_right
  glaze: 0xF04A2, // md-contrast_circle, standing in for a tint
  trash: 0xF0A79, // md_delete_sweep, for where a deleted shot goes
  alert: 0xF05D6, // md-alert_circle_outline
  cameraTimer: 0xF0109, // md-camera_timer
  recordDot: 0xF0EC2 // md-record_circle
}

function glyphForCodePoint(codepoint) {
  var value = Number(codepoint)
  if (!isFinite(value) || value < 0) return ""
  if (value <= 0xFFFF) return String.fromCharCode(value)
  var offset = value - 0x10000
  return String.fromCharCode(0xD800 + (offset >> 10), 0xDC00 + (offset & 0x3FF))
}

var ICON = {}
for (var iconName in ICON_CODEPOINTS) ICON[iconName] = glyphForCodePoint(ICON_CODEPOINTS[iconName])

var DEFAULT_SETTINGS = {
  // Off by default: the clipboard belongs to whoever is using the machine, so taking a
  // shot must not replace what is already on it. Copying is a press on the card, and
  // copying every capture on its way past is something to opt into.
  copyToClipboard: false,
  saveToDisk: true,
  showResult: true,
  openAnnotate: false,
  showCursor: false,
  // Deleting is a deliberate press and the card names the file, so no second
  // question by default.
  confirmDelete: false,
  exportDir: "",
  // On by default, at the middle step: the capture writes at the level grim writes fast so
  // the card can appear at once, and this is the pass that re-compresses the file after
  // that, in the background, where it cannot delay anything the user sees. It is the only
  // setting that spends CPU after a shot is taken, so Off is a real choice.
  optimizeShots: 5,
  glaze: 0.1,
  dim: 0,
  deleteMode: "trash",
  cardWidth: 500
}

var DELAY_CHOICES = [0, 3, 5, 10, 15]

// Session-only one-shot self-timer state shared across the bar icon, dropdown,
// and overlay (.pragma library gives one module instance per shell process).
// Arming a timer applies only to the next capture, then resets to Off.
var _timerState = { armedDelay: 0, countingDown: false, countdown: 0 }
var _timerListeners = []

function timerState() {
  return {
    armedDelay: _timerState.armedDelay,
    countingDown: _timerState.countingDown,
    countdown: _timerState.countdown
  }
}

function setTimerState(patch) {
  var p = patch || {}
  var next = {
    armedDelay: "armedDelay" in p ? normalizeDelay(p.armedDelay) : _timerState.armedDelay,
    countingDown: "countingDown" in p ? p.countingDown === true : _timerState.countingDown,
    countdown: "countdown" in p ? Math.max(0, Math.round(Number(p.countdown) || 0)) : _timerState.countdown
  }
  if (next.armedDelay === _timerState.armedDelay
    && next.countingDown === _timerState.countingDown
    && next.countdown === _timerState.countdown) return timerState()
  _timerState = next
  var snapshot = timerState()
  var listeners = _timerListeners.slice()
  for (var i = 0; i < listeners.length; i++) {
    try { listeners[i](snapshot) } catch (e) {}
  }
  return snapshot
}

function consumeArmedDelay() {
  var wait = _timerState.armedDelay
  if (wait > 0) {
    setTimerState({ armedDelay: 0, countingDown: true, countdown: wait })
    return wait
  }
  if (_timerState.countingDown || _timerState.countdown !== 0) {
    setTimerState({ armedDelay: 0, countingDown: false, countdown: 0 })
  }
  return 0
}

function tickCountdown() {
  var next = Math.max(0, _timerState.countdown - 1)
  if (next <= 0) {
    setTimerState({ countingDown: false, countdown: 0 })
    return 0
  }
  setTimerState({ countingDown: true, countdown: next })
  return next
}

function clearCountdown() {
  setTimerState({ countingDown: false, countdown: 0 })
}

function onTimerStateChanged(fn) {
  if (typeof fn !== "function") return function () {}
  _timerListeners.push(fn)
  return function () {
    var index = _timerListeners.indexOf(fn)
    if (index >= 0) _timerListeners.splice(index, 1)
  }
}

function fillArgs(template, values) {
  var text = String(template === undefined || template === null ? "" : template)
  var list = Array.isArray(values) ? values : []
  for (var i = 0; i < list.length; i++) {
    text = text.split("%" + (i + 1)).join(String(list[i]))
  }
  return text
}

// Adapter over Commons.Translations + Commons.I18n. Callers without a live
// catalog (such as existing unit tests) fall back to the English defaults.
function resolveWords(words) {
  var w = words || {}
  return {
    t: typeof w.t === "function"
      ? function (key, fallback) { return w.t(key, fallback) }
      : function (_key, fallback) { return fallback },
    tn: typeof w.tn === "function"
      ? function (key, count, oneFallback, otherFallback) {
          return w.tn(key, count, Math.abs(Number(count)) === 1 ? oneFallback : otherFallback)
        }
      : function (_key, count, oneFallback, otherFallback) {
          return Math.abs(Number(count)) === 1 ? oneFallback : otherFallback
        },
    fmt: typeof w.fmt === "function"
      ? function (value, decimals) { return w.fmt(value, decimals) }
      : function (value, decimals) {
          var n = Number(value)
          if (!isFinite(n)) return String(value)
          return decimals === undefined ? String(n) : n.toFixed(decimals)
        },
    date: typeof w.date === "function"
      ? function (ms) { return w.date(ms) }
      : function (ms) { return new Date(ms).toISOString().slice(0, 10) }
  }
}

// How much white is washed over the selection while aiming. It is the only
// visual the user tunes by eye, so it steps through named levels rather than
// being a free number: 0.05 was invisible, 0.16 was raised as too much, and the
// default sits between them.
var GLAZE_CHOICES = [
  { value: 0, label: "Off", key: "level.off" },
  { value: 0.06, label: "Subtle", key: "level.subtle" },
  { value: 0.1, label: "Light", key: "level.light" },
  { value: 0.14, label: "Medium", key: "level.medium" },
  { value: 0.2, label: "Strong", key: "level.strong" }
]

// How dark the rest of the screen goes while a selection is being made. Off by
// default: the glaze on the selection and the hairline around it say what is
// chosen, and the screen behind stays readable.
var DIM_CHOICES = [
  { value: 0, label: "Off", key: "level.off" },
  { value: 0.25, label: "Light", key: "level.light" },
  { value: 0.4, label: "Medium", key: "level.medium" },
  { value: 0.55, label: "Strong", key: "level.strong" }
]

// What the second stage of a capture spends its CPU on. The values are zlib levels: the
// capture itself is always written at level 1, because that is the one that is fast
// enough to be in front of the card. 3 would be a step with nothing in it, and 9 costs
// six times the CPU of 5 for about 5% more — measured on a 2880x1800 shot, see
// tests/manual/optimize.sh.
var OPTIMIZE_CHOICES = [
  { value: 0, label: "Off", key: "level.off" },
  { value: 5, label: "Balanced", key: "level.balanced" },
  { value: 9, label: "Smallest", key: "level.smallest" }
]

// How wide the action card is. The preview fills the card's width, so this is the
// size of the screenshot you are looking at; the rows get the room with it. Widths
// are logical, the same units the rest of the theme uses.
var CARD_WIDTHS = [
  { value: 360, label: "Compact", key: "level.compact" },
  { value: 500, label: "Normal", key: "level.normal" },
  { value: 620, label: "Wide", key: "level.wide" },
  { value: 760, label: "Extra wide", key: "level.extraWide" }
]

function normalizeCardWidth(value) { return normalizeLevel(CARD_WIDTHS, value, 500) }
function prevCardWidth(value) { return nextLevel(CARD_WIDTHS.slice().reverse(), value, 500) }

// Dragging an edge of the card resizes it the way a centred window would: both
// sides move out together, so the width is twice the distance from the middle to
// the pointer. Raw pixels; the caller snaps them to an offered width.
function dragCardWidth(edge, pointerX, centreX, bounds) {
  var x = Number(pointerX), c = Number(centreX)
  if (!isFinite(x) || !isFinite(c)) return 0
  var half = String(edge || "right") === "left" ? c - x : x - c
  var width = Math.round(2 * half)
  var limit = Number(bounds) > 0 ? Number(bounds) : width
  return Math.max(0, Math.min(limit, width))
}
function cardWidthLabel(value, words) { return levelLabel(CARD_WIDTHS, value, 500, words) }
function nextCardWidth(value) { return nextLevel(CARD_WIDTHS, value, 500) }

// Where a deleted screenshot goes. Trash by default: deleting a shot is a
// keystroke away and the file manager can still get it back.
var DELETE_MODES = [
  { value: "trash", label: "Trash", key: "level.trash" },
  { value: "permanently", label: "Permanently", key: "level.permanently" }
]

// Both are "pick one of a few named steps", so they share one implementation.
function normalizeLevel(choices, value, fallback) {
  var number = Number(value)
  if (!isFinite(number)) return fallback
  var best = choices[0]
  for (var i = 1; i < choices.length; i++) {
    if (Math.abs(choices[i].value - number) < Math.abs(best.value - number)) best = choices[i]
  }
  return best.value
}

function levelLabel(choices, value, fallback, words) {
  var w = resolveWords(words)
  var snapped = normalizeLevel(choices, value, fallback)
  for (var i = 0; i < choices.length; i++) {
    if (choices[i].value === snapped) {
      return choices[i].key ? w.t(choices[i].key, choices[i].label) : choices[i].label
    }
  }
  return choices[0].key ? w.t(choices[0].key, choices[0].label) : choices[0].label
}

function nextLevel(choices, value, fallback) {
  var snapped = normalizeLevel(choices, value, fallback)
  for (var i = 0; i < choices.length; i++) {
    if (choices[i].value === snapped) return choices[(i + 1) % choices.length].value
  }
  return choices[0].value
}

// --------------------------------------------------------------- formatting

function localPathFromUrl(url) {
  var text = String(url || "")
  if (text.indexOf("file://") === 0) text = text.slice(7)
  try {
    text = decodeURIComponent(text)
  } catch (e) { /* leave the raw path if it is not percent-encoded */ }
  if (text.length > 1 && text.charAt(text.length - 1) === "/") text = text.slice(0, -1)
  return text
}

function basename(path) {
  var text = String(path || "")
  var slash = text.lastIndexOf("/")
  return slash >= 0 ? text.slice(slash + 1) : text
}

function dirname(path) {
  var text = String(path || "")
  var slash = text.lastIndexOf("/")
  return slash > 0 ? text.slice(0, slash) : "/"
}

function formatBytes(bytes, words) {
  var value = Number(bytes)
  if (!isFinite(value) || value < 0) return ""
  var w = resolveWords(words)
  if (value < 1024) return w.fmt(Math.round(value)) + " B"
  if (value < 1024 * 1024) return w.fmt(Math.round(value / 1024)) + " KB"
  if (value < 1024 * 1024 * 1024) return w.fmt(value / (1024 * 1024), 1) + " MB"
  return w.fmt(value / (1024 * 1024 * 1024), 1) + " GB"
}

function formatAge(ageMs, nowMs, words) {
  var value = Number(ageMs)
  if (!isFinite(value) || value < 0) return ""
  var w = resolveWords(words)
  var now = isFinite(Number(nowMs)) ? Number(nowMs) : value
  var seconds = Math.floor((now - value) / 1000)
  if (seconds < 45) return w.t("age.justNow", "just now")
  var minutes = Math.floor(seconds / 60)
  if (minutes < 60) {
    return fillArgs(w.tn("age.minutesAgo", minutes, "%1 min ago", "%1 min ago"), [w.fmt(minutes)])
  }
  var hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return fillArgs(w.tn("age.hoursAgo", hours, "%1 hour ago", "%1 hours ago"), [w.fmt(hours)])
  }
  var days = Math.floor(hours / 24)
  if (days < 14) {
    return fillArgs(w.tn("age.daysAgo", days, "%1 day ago", "%1 days ago"), [w.fmt(days)])
  }
  return w.date(value)
}

// Modern display shapes, longest side first, with the devices that made them
// familiar. Only shapes you meet today: a 5:4 selection is just a rectangle, and
// naming it "5:4" tells nobody anything. The comparison is on the shape, so a
// portrait selection matches the same entry as its landscape twin.
var RATIOS = [
  { ratio: 32 / 9, label: "32:9", name: "super ultrawide", key: "ratio.superUltrawide" },
  { ratio: 21 / 9, label: "21:9", name: "ultrawide", key: "ratio.ultrawide" },
  { ratio: 20 / 9, label: "20:9", name: "Android" },
  { ratio: 19.5 / 9, label: "19.5:9", name: "iPhone" },
  { ratio: 2, label: "2:1", name: "18:9" },
  { ratio: 16 / 9, label: "16:9", name: "" },
  { ratio: 16 / 10, label: "16:10", name: "MacBook" },
  { ratio: 3 / 2, label: "3:2", name: "Surface" },
  { ratio: 4 / 3, label: "4:3", name: "iPad" },
  { ratio: 1, label: "1:1", name: "" }
]

// How far off a ratio can be and still be called that ratio. A selection drawn by
// hand lands on whole pixels, so an intended 16:9 is routinely 1.777 or 1.779.
// Wide enough for the shapes the world rounds: 3440x1440 is what everyone calls 21:9
// even though it is 21.5:9, and the tightest pair in the list (16:10 and 3:2) is 6.7%
// apart, so nothing here can be mistaken for its neighbour — and when two are close,
// the closer one wins.
var RATIO_TOLERANCE = 0.03

function ratioLabel(width, height) {
  var w = Number(width), h = Number(height)
  if (!isFinite(w) || !isFinite(h) || w <= 0 || h <= 0) return ""
  var shape = Math.max(w, h) / Math.min(w, h)
  var best = null
  for (var i = 0; i < RATIOS.length; i++) {
    var off = Math.abs(shape - RATIOS[i].ratio) / RATIOS[i].ratio
    if (off <= RATIO_TOLERANCE && (best === null || off < best.off)) {
      best = { off: off, entry: RATIOS[i] }
    }
  }
  return best ? best.entry.label : ""
}

function ratioName(width, height, words) {
  var shape = ratioLabel(width, height)
  if (!shape) return ""
  var w = resolveWords(words)
  for (var i = 0; i < RATIOS.length; i++) {
    if (RATIOS[i].label === shape) {
      return RATIOS[i].key ? w.t(RATIOS[i].key, RATIOS[i].name) : RATIOS[i].name
    }
  }
  return ""
}

// "1440 × 900 · 16:10": what the size label and the card's caption both say, so the
// two cannot drift apart.
function dimensionLabel(width, height, words) {
  var dimensions = formatDimensions(width, height, words)
  var ratio = ratioLabel(width, height)
  var name = ratioName(width, height, words)
  if (!dimensions) return ratio
  if (!ratio) return dimensions
  return dimensions + " · " + ratio + (name ? " (" + name + ")" : "")
}

function formatDimensions(width, height, words) {
  var w = Number(width)
  var h = Number(height)
  if (!isFinite(w) || !isFinite(h) || w <= 0 || h <= 0) return ""
  var tr = resolveWords(words)
  return tr.fmt(w) + " × " + tr.fmt(h)
}

function shotDetail(shot, nowMs, words) {
  var parts = []
  // When it was taken leads the line: that is what a history list is read for.
  // Size follows, and dimensions only when they are known (a listed file carries
  // no image size, the card's own shot does).
  var age = formatAge(shot ? shot.mtime : 0, nowMs, words)
  if (age) parts.push(age)
  var size = formatBytes(shot ? shot.size : 0, words)
  if (size) parts.push(size)
  var dimensions = formatDimensions(shot ? shot.width : 0, shot ? shot.height : 0, words)
  if (dimensions) parts.push(dimensions)
  return parts.join(" · ")
}

// --------------------------------------------------------------- parsing

// One JSON object per file from bin/snapmenu-list.py. Newlines and tabs in a
// filename stay escaped within the JSON string; they cannot forge another row.
function parseRecentShots(text, limit) {
  var lines = String(text || "").split("\n")
  var out = []
  for (var i = 0; i < lines.length; i++) {
    var record
    try { record = JSON.parse(lines[i]) } catch (e) { continue }
    if (!record || typeof record.path !== "string" || !record.path) continue
    var mtime = Number(record.mtime)
    var size = Number(record.size)
    if (!isFinite(mtime) || !isFinite(size) || size < 0) continue
    out.push({ path: record.path, name: basename(record.path), size: size,
      mtime: Math.round(mtime * 1000) })
  }
  out.sort(function (a, b) { return b.mtime - a.mtime })
  var max = Number(limit)
  if (!isFinite(max) || max <= 0) max = out.length
  return out.slice(0, max)
}

// The capture helper prints exactly one JSON line; be tolerant of anything
// else a shell profile might have added to stdout.
// The second stage of a capture reports sizes, not pixels: the caller has a shot on screen
// already and only needs to know whether the file behind it changed.
function parseOptimizeResult(text) {
  var out = { ok: false, reason: "no-output", path: "", before: 0, after: 0, saved: false,
    savedBytes: 0 }
  var parsed = null
  var lines = String(text || "").split("\n")
  for (var i = lines.length - 1; i >= 0; i--) {
    var line = String(lines[i]).replace(/^\s+|\s+$/g, "")
    if (!line || line.charAt(0) !== "{") continue
    try {
      parsed = JSON.parse(line)
    } catch (e) {
      parsed = null
    }
    if (parsed && typeof parsed === "object") break
    parsed = null
  }
  if (!parsed || typeof parsed !== "object") return out
  out.ok = parsed.ok === true
  out.reason = String(parsed.reason || (out.ok ? "" : "no-output"))
  out.path = String(parsed.path || "")
  out.before = isFinite(Number(parsed.before)) ? Math.max(0, Math.round(Number(parsed.before))) : 0
  out.after = isFinite(Number(parsed.after)) ? Math.max(0, Math.round(Number(parsed.after))) : 0
  out.saved = out.ok && parsed.saved === true
  out.savedBytes = out.saved && out.before > out.after ? out.before - out.after : 0
  return out
}

// omarchy-file-select prints a path only when the portal accepted it. Exit 1
// means Cancel (or its unanswered-dialog timeout); exit 2 means the chooser
// could not run. Do not turn either into an empty image path.
function chooserResult(exitCode, text) {
  var path = String(text || "").split("\n")[0].replace(/^\s+|\s+$/g, "")
  if (exitCode === 0 && path) return { status: "selected", path: path }
  if (exitCode === 1) return { status: "cancelled", path: "" }
  return { status: "failed", path: "" }
}

function parseCaptureResult(text) {
  var lines = String(text || "").split("\n")
  for (var i = lines.length - 1; i >= 0; i--) {
    var line = String(lines[i]).replace(/^\s+|\s+$/g, "")
    if (!line || line.charAt(0) !== "{") continue
    var parsed = null
    try {
      parsed = JSON.parse(line)
    } catch (e) {
      parsed = null
    }
    if (!parsed || typeof parsed.ok !== "boolean") continue
    var monitor = parsed.monitor && typeof parsed.monitor === "object" ? parsed.monitor : null
    return {
      ok: parsed.ok === true,
      path: String(parsed.path || ""),
      reason: String(parsed.reason || ""),
      width: Number(parsed.width || 0),
      height: Number(parsed.height || 0),
      mode: String(parsed.mode || ""),
      temporary: parsed.temporary === true,
      originX: Number(parsed.x || 0),
      originY: Number(parsed.y || 0),
      monitor: monitor,
      // The helper reports whether it can cut the frame file directly; a
      // missing field means we must assume the screen-reading fallback.
      cropper: parsed.cropper === true,
      // Whether the helper managed to stop our layer surfaces from fading.
      noAnim: parsed.noAnim === true
    }
  }
  return {
    ok: false, path: "", reason: "no-output", width: 0, height: 0,
    mode: "", temporary: false, originX: 0, originY: 0, monitor: null, cropper: false,
    noAnim: false
  }
}

// `--rects` output: the focused monitor plus every window on its workspace, all
// in global logical coordinates.
function parseRects(text) {
  var lines = String(text || "").split("\n")
  for (var i = lines.length - 1; i >= 0; i--) {
    var line = String(lines[i]).replace(/^\s+|\s+$/g, "")
    if (!line || line.charAt(0) !== "{") continue
    var parsed = null
    try {
      parsed = JSON.parse(line)
    } catch (e) {
      parsed = null
    }
    if (!parsed || parsed.ok !== true) continue
    var rects = []
    if (Array.isArray(parsed.rects)) {
      for (var j = 0; j < parsed.rects.length; j++) {
        var rect = parsed.rects[j]
        if (!rect) continue
        rects.push({
          kind: String(rect.kind || "window"),
          label: String(rect.label || ""),
          x: Number(rect.x || 0),
          y: Number(rect.y || 0),
          width: Number(rect.width || 0),
          height: Number(rect.height || 0)
        })
      }
    }
    return { ok: true, rects: rects, monitor: parsed.monitor || null }
  }
  return { ok: false, rects: [], monitor: null }
}

function reasonMessage(reason, words) {
  var value = String(reason || "")
  var w = resolveWords(words)
  if (value === "cancelled") return w.t("error.cancelled", "Capture cancelled")
  if (value === "no-previous") return w.t("error.noPrevious", "No previous area yet — capture an area first")
  if (value === "no-image") return w.t("error.noImage", "No image in the clipboard")
  if (value === "clipboard-failed") return w.t("error.clipboardFailed", "Could not read the clipboard image")
  if (value === "clipboard-too-large") return w.t("error.clipboardTooLarge", "Clipboard image is too large (max 50 MB)")
  if (value === "clipboard-timeout") return w.t("error.clipboardTimeout", "Clipboard image transfer timed out")
  if (value === "grim-failed") return w.t("error.grimFailed", "Capture failed (grim)")
  if (value === "grim-missing") return w.t("error.grimMissing", "grim is not installed")
  if (value === "helper-failed") return w.t("error.helperFailed", "The capture helper failed to run")
  if (value === "freeze-failed") return w.t("error.freezeFailed", "Could not freeze the screen")
  if (value === "no-monitor") return w.t("error.noMonitor", "No focused monitor")
  if (value === "no-request") return w.t("error.noRequest", "Nothing to capture")
  if (value === "delete-failed") return w.t("error.deleteFailed", "Could not delete the screenshot")
  if (value === "write-failed") return w.t("error.writeFailed", "Could not write the screenshot")
  if (value === "picker-missing") return w.t("error.pickerMissing", "omarchy-capture-region is not installed")
  if (value === "no-output") return w.t("error.noOutput", "The capture helper returned nothing")
  return fillArgs(w.t("error.generic", "Capture failed: %1"), [value])
}

// ~/.config/user-dirs.dirs is a shell file, so read XDG_PICTURES_DIR out of it
// rather than trusting an environment variable the session may not export.
function xdgPicturesDir(text, home) {
  var match = /XDG_PICTURES_DIR="([^"]*)"/.exec(String(text || ""))
  if (!match) return ""
  var value = match[1]
  if (!value) return ""
  return value.replace(/^\$HOME/, String(home || ""))
}

// --------------------------------------------------------------- settings

function boolValue(value, fallback) {
  if (value === true || value === false) return value
  if (value === "true" || value === "yes" || value === "on" || value === 1 || value === "1") return true
  if (value === "false" || value === "no" || value === "off" || value === 0 || value === "0") return false
  return fallback
}

function normalizeDelay(value) {
  var number = Number(value)
  if (!isFinite(number) || number <= 0) return 0
  for (var i = 0; i < DELAY_CHOICES.length; i++) {
    if (DELAY_CHOICES[i] === number) return number
  }
  return 0
}

// Snaps to the nearest level, so a hand-edited shell.json still works.
function normalizeGlaze(value) { return normalizeLevel(GLAZE_CHOICES, value, 0.1) }
function glazeLabel(value, words) { return levelLabel(GLAZE_CHOICES, value, 0.1, words) }
function nextGlaze(value) { return nextLevel(GLAZE_CHOICES, value, 0.1) }
function normalizeOptimize(value) { return normalizeLevel(OPTIMIZE_CHOICES, value, 5) }
function optimizeLabel(value, words) { return levelLabel(OPTIMIZE_CHOICES, value, 5, words) }
function nextOptimize(value) { return nextLevel(OPTIMIZE_CHOICES, value, 5) }

function normalizeDeleteMode(value) {
  var wanted = String(value === undefined || value === null ? "" : value)
  for (var i = 0; i < DELETE_MODES.length; i++) {
    if (DELETE_MODES[i].value === wanted) return wanted
  }
  // Anything else (including the booleans an older config might carry) is read
  // as the safe answer.
  return "trash"
}

function deleteModeLabel(value, words) {
  var w = resolveWords(words)
  var mode = normalizeDeleteMode(value)
  for (var i = 0; i < DELETE_MODES.length; i++) {
    if (DELETE_MODES[i].value === mode) return w.t(DELETE_MODES[i].key, DELETE_MODES[i].label)
  }
  return w.t(DELETE_MODES[0].key, DELETE_MODES[0].label)
}

function nextDeleteMode(value) {
  var mode = normalizeDeleteMode(value)
  for (var i = 0; i < DELETE_MODES.length; i++) {
    if (DELETE_MODES[i].value === mode) return DELETE_MODES[(i + 1) % DELETE_MODES.length].value
  }
  return DELETE_MODES[0].value
}

function normalizeDim(value) { return normalizeLevel(DIM_CHOICES, value, 0) }
function dimLabel(value, words) { return levelLabel(DIM_CHOICES, value, 0, words) }
function nextDim(value) { return nextLevel(DIM_CHOICES, value, 0) }

function normalizeSettings(raw) {
  var out = {}
  for (var key in DEFAULT_SETTINGS) out[key] = DEFAULT_SETTINGS[key]
  if (!raw || typeof raw !== "object") return out
  if ("copyToClipboard" in raw) out.copyToClipboard = boolValue(raw.copyToClipboard, out.copyToClipboard)
  if ("saveToDisk" in raw) out.saveToDisk = boolValue(raw.saveToDisk, out.saveToDisk)
  if ("showResult" in raw) out.showResult = boolValue(raw.showResult, out.showResult)
  if ("openAnnotate" in raw) out.openAnnotate = boolValue(raw.openAnnotate, out.openAnnotate)
  if ("showCursor" in raw) out.showCursor = boolValue(raw.showCursor, out.showCursor)
  if ("confirmDelete" in raw) out.confirmDelete = boolValue(raw.confirmDelete, out.confirmDelete)
  if ("exportDir" in raw) out.exportDir = String(raw.exportDir || "")
  if ("optimizeShots" in raw) out.optimizeShots = normalizeOptimize(raw.optimizeShots)
  if ("glaze" in raw) out.glaze = normalizeGlaze(raw.glaze)
  if ("dim" in raw) out.dim = normalizeDim(raw.dim)
  if ("deleteMode" in raw) out.deleteMode = normalizeDeleteMode(raw.deleteMode)
  if ("cardWidth" in raw) out.cardWidth = normalizeCardWidth(raw.cardWidth)
  return out
}

// Every section Omarchy's bar layout can place a widget in (matches Util.barSections).
var BAR_SECTIONS = ["left", "centerBegin", "center", "centerEnd", "tray", "right"]

// Settings live inline on this plugin's shell.json entry: the bar layout slot
// when the widget is on the bar, otherwise a top-level plugins[] entry. Both
// are user-editable by hand, and `omarchy bar` / updateEntryInline() write the
// same place.
function entryFromShellConfig(text, pluginId) {
  var config = null
  try {
    config = JSON.parse(String(text || ""))
  } catch (e) {
    config = null
  }
  if (!config || typeof config !== "object") return null

  var layout = config.bar && config.bar.layout ? config.bar.layout : null
  for (var s = 0; s < BAR_SECTIONS.length; s++) {
    var list = layout ? layout[BAR_SECTIONS[s]] : null
    if (!Array.isArray(list)) continue
    for (var i = 0; i < list.length; i++) {
      var candidate = list[i]
      var id = typeof candidate === "string" ? candidate : (candidate ? candidate.id : "")
      if (String(id || "") !== String(pluginId)) continue
      return typeof candidate === "string" ? { id: candidate } : candidate
    }
  }

  if (Array.isArray(config.plugins)) {
    for (var j = 0; j < config.plugins.length; j++) {
      var plugin = config.plugins[j]
      if (plugin && String(plugin.id || "") === String(pluginId)) return plugin
    }
  }
  return null
}

function settingsFromShellConfig(text, pluginId) {
  return normalizeSettings(entryFromShellConfig(text, pluginId))
}

// ------------------------------------------------------------- selection

// Two drag corners -> a rect with rounded, non-negative geometry. Rounding the
// corners before taking the difference keeps the rect aligned to whole logical
// pixels, which is what grim crops on.
function normalizeDrag(startX, startY, endX, endY) {
  var x1 = Math.round(Math.min(startX, endX))
  var y1 = Math.round(Math.min(startY, endY))
  var x2 = Math.round(Math.max(startX, endX))
  var y2 = Math.round(Math.max(startY, endY))
  return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) }
}

// Drag maths with the picker's modifier constraints.
//
//   free   - both axes follow the pointer
//   width  - Shift: the height is frozen and only the width changes, a band
//            you widen from where the drag started
//   height - Shift+Ctrl: the mirror — the width is frozen and only the height
//            changes, a column you run down the screen
//   ratio  - Ctrl: the aspect ratio is locked
//
// A constraint with nothing to work from (no stored height, width or ratio
// yet) falls back to a free drag rather than producing a degenerate rectangle.
function dragRect(state) {
  var s = state || {}
  var anchorX = Number(s.anchorX || 0)
  var anchorY = Number(s.anchorY || 0)
  var pointerX = Number(s.pointerX || 0)
  var pointerY = Number(s.pointerY || 0)
  var mode = String(s.mode || "free")
  var bounds = s.bounds || null
  var maxWidth = bounds ? Number(bounds.width || 0) : 0
  var maxHeight = bounds ? Number(bounds.height || 0) : 0

  var rect = normalizeDrag(anchorX, anchorY, pointerX, pointerY)

  if (mode === "width") {
    var lockedHeight = Number(s.lockedHeight || 0)
    if (!(lockedHeight > 0)) return rect
    // The band hangs from where the drag started, trimmed so it cannot run off
    // the bottom of the monitor (the width stays free, so it is not clipped).
    var allowed = maxHeight > 0
      ? Math.max(1, maxHeight - Math.round(anchorY)) : lockedHeight
    return {
      x: rect.x,
      y: Math.round(anchorY),
      width: rect.width,
      height: Math.round(Math.max(1, Math.min(lockedHeight, allowed)))
    }
  }

  if (mode === "height") {
    var lockedWidth = Number(s.lockedWidth || 0)
    if (!(lockedWidth > 0)) return rect
    // A column hanging from where the drag started, trimmed so it cannot run off
    // the right edge (the height stays free, so it is not clipped).
    var allowedWidth = maxWidth > 0
      ? Math.max(1, maxWidth - Math.round(anchorX)) : lockedWidth
    return {
      x: Math.round(anchorX),
      y: rect.y,
      width: Math.round(Math.max(1, Math.min(lockedWidth, allowedWidth))),
      height: rect.height
    }
  }

  if (mode === "ratio") {
    var dx = pointerX - anchorX
    var dy = pointerY - anchorY
    var ratio = Number(s.ratio || 0)
    // With nothing to lock onto, fall back to the monitor's own shape. Deriving
    // it from the first pointer movement instead is what made Ctrl feel like a
    // horizontal drag: the opening pixels of any drag are mostly sideways, so
    // the "locked" ratio came out very wide and the box grew along x.
    if (!(ratio > 0) && maxWidth > 0 && maxHeight > 0) ratio = maxWidth / maxHeight
    if (!(ratio > 0)) return rect

    // The axis that travelled further decides the size; the other follows.
    var width = Math.max(Math.abs(dx), Math.abs(dy) * ratio)
    var height = width / ratio
    var x = dx < 0 ? anchorX - width : anchorX
    var y = dy < 0 ? anchorY - height : anchorY

    // Stay on the monitor without breaking the ratio: scale both axes down,
    // then slide back inside.
    if (maxWidth > 0 && maxHeight > 0) {
      var scale = 1
      if (width > maxWidth) scale = maxWidth / width
      if (height * scale > maxHeight) scale = maxHeight / height
      if (scale < 1) {
        width *= scale
        height *= scale
        if (dx < 0) x = anchorX - width
        if (dy < 0) y = anchorY - height
      }
      x = Math.max(0, Math.min(x, maxWidth - width))
      y = Math.max(0, Math.min(y, maxHeight - height))
    }
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
  }

  return rect
}

// Which drag constraint a modifier state asks for. Shift and Ctrl both widen a
// band; together they run a column. dragRect also knows how to lock the aspect
// ratio, which no modifier is bound to at the moment — re-binding it is a
// change to this function.
function dragModeFor(shift, ctrl) {
  if (shift === true && ctrl === true) return "height"
  if (shift === true || ctrl === true) return "width"
  return "free"
}

// What the picker's legend calls the active constraint (empty for a free drag).
function dragConstraintLabel(mode, words) {
  var value = String(mode || "")
  var w = resolveWords(words)
  if (value === "width") return w.t("picker.constraintWidth", "width only")
  if (value === "height") return w.t("picker.constraintHeight", "height only")
  if (value === "ratio") return w.t("picker.constraintRatio", "aspect locked")
  return ""
}

// Overlay-local rect -> the global logical geometry grim takes.
function globalGeometry(rect, originX, originY) {
  if (!rect) return ""
  var x = Math.round(Number(rect.x || 0) + Number(originX || 0))
  var y = Math.round(Number(rect.y || 0) + Number(originY || 0))
  var width = Math.round(Number(rect.width || 0))
  var height = Math.round(Number(rect.height || 0))
  if (width <= 0 || height <= 0) return ""
  return x + "," + y + " " + width + "x" + height
}

function clipRectToBounds(rect, bounds) {
  if (!rect || !bounds) return null
  var x1 = Math.max(Number(rect.x || 0), Number(bounds.x || 0))
  var y1 = Math.max(Number(rect.y || 0), Number(bounds.y || 0))
  var x2 = Math.min(Number(rect.x || 0) + Number(rect.width || 0),
    Number(bounds.x || 0) + Number(bounds.width || 0))
  var y2 = Math.min(Number(rect.y || 0) + Number(rect.height || 0),
    Number(bounds.y || 0) + Number(bounds.height || 0))
  if (x2 - x1 <= 0 || y2 - y1 <= 0) return null
  return {
    kind: String(rect.kind || "window"),
    label: String(rect.label || ""),
    x: Math.round(x1), y: Math.round(y1),
    width: Math.round(x2 - x1), height: Math.round(y2 - y1)
  }
}

// Global rects -> overlay-local rects, keeping only what the frozen monitor can
// show. Rects that straddle two monitors are clipped to this one so a snapped
// capture never asks grim for pixels the monitor does not have.
function localRects(rects, originX, originY, width, height) {
  var list = Array.isArray(rects) ? rects : []
  var bounds = { x: 0, y: 0, width: Number(width || 0), height: Number(height || 0) }
  var out = []
  for (var i = 0; i < list.length; i++) {
    var moved = {
      kind: String(list[i].kind || "window"),
      label: String(list[i].label || ""),
      x: Number(list[i].x || 0) - Number(originX || 0),
      y: Number(list[i].y || 0) - Number(originY || 0),
      width: Number(list[i].width || 0),
      height: Number(list[i].height || 0)
    }
    var clipped = clipRectToBounds(moved, bounds)
    if (clipped) out.push(clipped)
  }
  return out
}

function rectArea(rect) {
  if (!rect) return 0
  return Math.max(0, Number(rect.width || 0)) * Math.max(0, Number(rect.height || 0))
}

// Windows in reading order (top to bottom, then left to right) — the order the
// unified capture overlay cycles through with Tab.
function windowRects(rects) {
  var list = Array.isArray(rects) ? rects : []
  var out = []
  for (var i = 0; i < list.length; i++) {
    if (list[i] && String(list[i].kind || "") === "window") out.push(list[i])
  }
  out.sort(function (a, b) {
    if (a.y !== b.y) return a.y - b.y
    return a.x - b.x
  })
  return out
}

function nextRect(rects, current, delta) {
  var list = windowRects(rects)
  if (list.length === 0) return null
  var step = Number(delta) < 0 ? -1 : 1
  var index = -1
  for (var i = 0; i < list.length; i++) {
    if (current && list[i].x === current.x && list[i].y === current.y
      && list[i].width === current.width && list[i].height === current.height) {
      index = i
      break
    }
  }
  if (index === -1) return step > 0 ? list[0] : list[list.length - 1]
  return list[(index + step + list.length) % list.length]
}

// What the bar glyph should be right now: the icon itself says whether a
// self-timer is armed or a recording is running, so the state is visible
// without opening anything. Tone is semantic; the widget maps it to colours.
function barIcon(state, words) {
  var s = state || {}
  var w = resolveWords(words)

  if (s.recording === true) {
    return {
      glyph: ICON.recordDot,
      tone: "recording",
      label: "",
      tooltip: w.t("bar.recordingTooltip", "Snapmenu — recording · click to stop")
    }
  }

  if (s.countingDown === true) {
    var remaining = Math.max(0, Math.round(Number(s.countdown) || 0))
    var fmtRem = w.fmt(remaining)
    return {
      glyph: ICON.cameraTimer,
      tone: "countdown",
      label: remaining > 0 ? fillArgs(w.t("bar.countdownBadge", "%1s"), [fmtRem]) : "",
      tooltip: fillArgs(
        w.t("bar.countdownTooltip", "Snapmenu — capturing in %1 s · click to cancel"),
        [fmtRem]
      )
    }
  }

  var delay = normalizeDelay(s.delay)
  if (delay > 0) {
    return {
      glyph: ICON.cameraTimer,
      tone: "armed",
      label: "",
      tooltip: fillArgs(
        w.t("bar.armedTooltip", "Snapmenu — self-timer %1 (next shot) · click for the menu"),
        [delayLabel(delay, words)]
      )
    }
  }

  return {
    glyph: ICON.camera,
    tone: "idle",
    label: "",
    tooltip: w.t("bar.idleTooltip", "Snapmenu — screenshot menu")
  }
}

// What clicking the bar button does, kept next to barIcon() so the tooltip's
// "click to stop" / "click to cancel" promises and the button handler cannot drift.
function barPressAction(button, state) {
  var b = String(button || "left")
  var s = state || {}
  if (b === "right") return { kind: "command", payload: { action: "capture", mode: "region" } }
  if (b === "middle") return { kind: "command", payload: { stage: "history" } }
  if (s.recording === true) return { kind: "command", payload: { action: "stop-record" } }
  if (s.countingDown === true) return { kind: "command", payload: { action: "cancel-capture" } }
  return { kind: "toggle" }
}

// Rows that cycle an option in-place inside the dropdown rather than handing off
// to a capture or opening a full-screen stage.
function menuRowKeepsPopupOpen(row) {
  if (!row || typeof row !== "object") return false
  if (row.action === "cycle-delay") return true
  return !!(row.payload && row.payload.action === "set-delay")
}

// Which actions put a question in front of the user first. Only deletion is
// destructive, and only when the setting asks for it.
function needsConfirm(action, settings) {
  if (String(action || "") !== "delete") return false
  return normalizeSettings(settings).confirmDelete === true
}

// Browsing the history: the shot next to this one, older or newer, and where a
// path sits in the list. The list is newest first, so "newer" walks backwards.
// An empty string means there is nothing that way.
function indexOfShot(shots, path) {
  var list = Array.isArray(shots) ? shots : []
  var wanted = String(path || "")
  for (var i = 0; i < list.length; i++) {
    if (String(list[i].path || "") === wanted) return i
  }
  return -1
}

function neighbourShot(shots, path, direction) {
  var list = Array.isArray(shots) ? shots : []
  if (list.length === 0) return ""
  var step = String(direction) === "newer" ? -1 : 1
  var at = indexOfShot(list, path)
  if (at === -1) return String(list[0].path || "")
  var next = at + step
  if (next < 0 || next >= list.length) return ""
  return String(list[next].path || "")
}

// Which checkbox glyph a toggle row shows.
function toggleGlyph(on) {
  return on === true ? ICON.toggleOn : ICON.toggleOff
}

function rectLabel(rect, words) {
  if (!rect) return ""
  var w = resolveWords(words)
  var name = String(rect.label || "")
  var size = w.fmt(Math.round(Number(rect.width || 0))) + " × " + w.fmt(Math.round(Number(rect.height || 0)))
  return name ? (name + "  ·  " + size) : size
}

// Smallest rect containing the point, which is how a click picks from
// overlapping window and monitor rects.
function rectAt(rects, x, y) {
  var list = Array.isArray(rects) ? rects : []
  var found = null
  for (var i = 0; i < list.length; i++) {
    var rect = list[i]
    if (!rect) continue
    if (x < rect.x || y < rect.y) continue
    if (x >= rect.x + rect.width || y >= rect.y + rect.height) continue
    if (!found || rectArea(rect) < rectArea(found)) found = rect
  }
  return found
}

// "X,Y WxH" -> { x, y, width, height } or null.
function parseGeometry(text) {
  var match = /^\s*(-?\d+)\s*,\s*(-?\d+)\s+(\d+)x(\d+)\s*$/.exec(String(text || ""))
  if (!match) return null
  var width = Number(match[3])
  var height = Number(match[4])
  if (!(width > 0) || !(height > 0)) return null
  return { x: Number(match[1]), y: Number(match[2]), width: width, height: height }
}

// ------------------------------------------------------------- selection

// The unified capture decision, in one place so it can be tested without a
// compositor: what a click or Enter would capture right now.
//
//   drag beats keyboard pick beats pointer hover beats the whole monitor
// Actions that put the shot somewhere else and are therefore finished the
// moment they run: the card has nothing left to say, so it closes. Navigation,
// settings and confirmation-first actions are not in this set.
function actionHandsOff(action) {
  var value = String(action || "")
  return value === "copy" || value === "annotate"
    || value === "share" || value === "reveal"
}

function candidateRect(state) {
  var s = state || {}
  if (s.dragging && s.selection) return s.selection
  if (s.keyboardActive && s.keyboardRect) return s.keyboardRect
  if (s.unified && s.hoverRect) return s.hoverRect
  if (s.selection) return s.selection
  return null
}

// Same, with the whole frozen monitor as the fallback, or null when there is
// not even a monitor to fall back to.
function selectionOrDefault(state) {
  var s = state || {}
  var rect = candidateRect(s)
  if (rect && Number(rect.width || 0) >= 1 && Number(rect.height || 0) >= 1) return rect

  var width = Number(s.monitorWidth || 0)
  var height = Number(s.monitorHeight || 0)
  if (width < 1 || height < 1) return null
  return { kind: "monitor", label: "", x: 0, y: 0, width: width, height: height }
}

// What the picker tells the user each gesture does, per mode.
function legendText(mode, words) {
  var m = String(mode || "")
  var w = resolveWords(words)
  if (m === "window") return w.t("picker.legendWindow", "Click a window · Tab cycles")
  if (m === "smart") return w.t("picker.legendSmart", "Drag a region · Tab cycles windows · click for the screen")
  return w.t("picker.legendRegion", "Drag a region · click for the screen")
}

// --------------------------------------------------------------- row lists

function delayLabel(seconds, words) {
  var value = normalizeDelay(seconds)
  var w = resolveWords(words)
  return value > 0
    ? fillArgs(w.t("countdown.seconds", "%1 s"), [w.fmt(value)])
    : w.t("level.off", "Off")
}

function nextDelay(seconds) {
  var value = normalizeDelay(seconds)
  for (var i = 0; i < DELAY_CHOICES.length; i++) {
    if (DELAY_CHOICES[i] === value) return DELAY_CHOICES[(i + 1) % DELAY_CHOICES.length]
  }
  return DELAY_CHOICES[0]
}

function shotCountLabel(count, words) {
  var value = Number(count)
  // Negative means "not counted here": the dropdown does not read the export
  // folder, so it says something neutral rather than claiming zero.
  if (!isFinite(value) || value < 0) return ""
  var w = resolveWords(words)
  if (value === 0) return w.t("menu.noShotsYet", "No shots recorded yet")
  var rounded = Math.round(value)
  return fillArgs(
    w.tn("menu.recentShots", rounded, "%1 recent shot", "%1 recent shots"),
    [w.fmt(rounded)]
  )
}

// How a deleted shot left the disk, for unit tests and English fallback.
function deleteVerb(mode) {
  if (String(mode || "") === "trash") return "Moved to trash"
  if (String(mode || "") === "missing") return "Already gone"
  return "Deleted"
}

// Whole-sentence deletion notification with %1 filled in, so other languages
// can reorder the filename instead of gluing a verb to a noun.
function deleteMessage(result, name, words) {
  var w = resolveWords(words)
  var r = result || {}
  var fileName = String(name || "")
  if (!r.ok) {
    if (!r.reason || r.reason === "delete-failed") {
      return fillArgs(w.t("toast.deleteFailedFile", "Could not delete %1"), [fileName])
    }
    return reasonMessage(r.reason, words) + " " + fileName
  }
  var mode = String(r.mode || "")
  if (mode === "trash") return fillArgs(w.t("toast.deletedTrash", "Moved to trash %1"), [fileName])
  if (mode === "missing") return fillArgs(w.t("toast.deletedMissing", "Already gone %1"), [fileName])
  return fillArgs(w.t("toast.deletedPermanent", "Deleted %1"), [fileName])
}

function stageTitle(stage, words) {
  var w = resolveWords(words)
  var s = String(stage || "menu")
  if (s === "history") return w.t("stage.history", "Capture History")
  if (s === "result") return w.t("stage.result", "Screenshot")
  if (s === "settings") return w.t("stage.settings", "Settings")
  if (s === "about") return w.t("stage.about", "About Snapmenu")
  return w.t("stage.menu", "Snapmenu")
}

function footerHint(stage, countingDown, words) {
  var w = resolveWords(words)
  if (countingDown === true) return w.t("hint.countdown", "Click pill to cancel")
  var s = String(stage || "menu")
  if (s === "history") return w.t("hint.history", "Enter open · ←→ browse · C copy · Esc back")
  if (s === "result") return w.t("hint.result", "C copy · ←→ history · Esc close")
  if (s === "settings") return w.t("hint.settings", "Enter toggle · Esc back")
  if (s === "about") return w.t("hint.about", "Esc back")
  return w.t("hint.menu", "Enter run · D timer · Esc close")
}

// The capture menu, mapped onto what Omarchy can actually do. Rows are
// plain data so the QML stays presentation and key routing only.
// What `wl-paste --list-types` can offer that the import knows how to write out, in the
// order the import tries them (a test keeps this list and the script's together). An
// image type outside it — an icon, an SVG — is not something the row could open.
var CLIPBOARD_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp",
  "image/gif", "image/bmp", "image/tiff"]

// The types arrive one per line, and the image is rarely the first one: a shell paste
// carries text/plain alongside it.
function clipboardHasImage(types) {
  var lines = String(types || "").slice(0, 16384).split("\n")
  var limit = Math.min(lines.length, 256)
  for (var i = 0; i < limit; i++) {
    var type = lines[i].replace(/^\s+|\s+$/g, "")
    if (type !== "" && CLIPBOARD_IMAGE_TYPES.indexOf(type) >= 0) return true
  }
  return false
}

// MIME type for an image on disk, used by the wl-copy fallback when copying
// an imported clipboard image or a file chosen through Open….
function imageMimeForPath(path) {
  var name = basename(path).toLowerCase()
  var dot = name.lastIndexOf(".")
  var ext = dot >= 0 ? name.slice(dot + 1) : ""
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg"
  if (ext === "webp") return "image/webp"
  if (ext === "gif") return "image/gif"
  if (ext === "bmp") return "image/bmp"
  if (ext === "tiff" || ext === "tif") return "image/tiff"
  return "image/png"
}

function menuRows(state, words) {
  var s = state || {}
  var w = resolveWords(words)
  var previous = s.hasPrevious === true
  var clipboardImage = s.hasClipboardImage === true
  var recording = s.recording === true
  var delay = normalizeDelay(s.delay)
  // Every selectable row carries the command a dropdown (or any other
  // renderer) sends to have it run. The overlay is the only thing that
  // executes them, so both surfaces cannot drift.
  var rows = [
    { kind: "action", id: "region-or-window", icon: ICON.regionOrWindow,
      label: w.t("menu.regionOrWindow", "Capture Region or Window"),
      detail: w.t("menu.regionOrWindowDetail", "Drag, or click a window or the screen"),
      action: "capture", mode: "smart", payload: { action: "capture", mode: "smart" } },
    { kind: "action", id: "area", icon: ICON.area,
      label: w.t("menu.area", "Capture Area"),
      action: "capture", mode: "region", payload: { action: "capture", mode: "region" } },
    // Only offered once there is a region to repeat, the same way Stop Recording
    // only appears while something is recording. A row that cannot be used is not
    // a row that needs a sentence: it is not a row.
    previous
      ? { kind: "action", id: "previous", icon: ICON.previous,
        label: w.t("menu.previous", "Capture Previous Area"),
        action: "capture", mode: "previous",
        payload: { action: "capture", mode: "previous" } }
      : null,
    { kind: "action", id: "fullscreen", icon: ICON.fullscreen,
      label: w.t("menu.fullscreen", "Capture Fullscreen"),
      detail: w.t("menu.fullscreenDetail", "The monitor under the pointer"),
      action: "capture", mode: "fullscreen",
      payload: { action: "capture", mode: "fullscreen" } },
    { kind: "action", id: "window", icon: ICON.window,
      label: w.t("menu.window", "Capture Window"),
      action: "capture", mode: "window", payload: { action: "capture", mode: "window" } },
    recording
      ? { kind: "action", id: "record-stop", icon: ICON.record,
        label: w.t("menu.stopRecord", "Stop Recording"),
        action: "stop-record", urgent: true, payload: { action: "stop-record" } }
      : { kind: "action", id: "record", icon: ICON.record,
        label: w.t("menu.record", "Record Screen"),
        action: "record", payload: { action: "record" } },
    { kind: "value", id: "timer", icon: ICON.timer,
      label: w.t("menu.timer", "Self-Timer"),
      value: delayLabel(delay, words),
      action: "cycle-delay", payload: { action: "set-delay", value: nextDelay(delay) } },
    { kind: "separator", id: "sep-line-open" },
    { kind: "action", id: "open", icon: ICON.open,
      label: w.t("menu.open", "Open…"),
      detail: w.t("menu.openDetail", "Annotate an image already on disk"),
      action: "open", payload: { action: "open" } },
    clipboardImage
      ? { kind: "action", id: "from-clipboard", icon: ICON.clipboard,
        label: w.t("menu.fromClipboard", "Open from Clipboard"),
        action: "from-clipboard", payload: { action: "from-clipboard" } }
      : null,
    { kind: "action", id: "history", icon: ICON.history,
      label: w.t("menu.history", "Capture History…"),
      detail: shotCountLabel(s.shotCount, words), action: "history",
      payload: { stage: "history" } },
    { kind: "separator", id: "sep-line-settings" },
    { kind: "action", id: "settings", icon: ICON.settings,
      label: w.t("menu.settings", "Settings…"),
      action: "settings", payload: { stage: "settings" } }
  ]
  return rows.filter(function (row) { return row !== null })
}

function historyRows(shots, nowMs, words) {
  var list = Array.isArray(shots) ? shots : []
  var w = resolveWords(words)
  var rows = []
  for (var i = 0; i < list.length; i++) {
    var shot = list[i]
    rows.push({
      kind: "shot",
      id: String(shot.path),
      icon: ICON.image,
      label: String(shot.name || basename(shot.path)),
      detail: shotDetail(shot, nowMs, words),
      path: String(shot.path),
      action: "open-shot"
    })
  }
  rows.push({ kind: "separator", id: "sep-line-back" })
  rows.push({ kind: "action", id: "back", icon: ICON.back,
    label: w.t("result.back", "Back to Menu"),
    detail: "Esc", action: "back" })
  rows.push({ kind: "action", id: "reveal-dir", icon: ICON.reveal,
    label: w.t("history.openExportDir", "Open Export Folder"),
    detail: w.t("history.openExportDirDetail", "Show the folder in Files"),
    action: "reveal-dir" })
  return rows
}

// Where the cursor goes when the history list is browsed with the arrows. Only
// shot rows are targets — the Back and Reveal rows sit under the list and are not
// part of walking it — and a direction that runs out of shots stays put, so the
// cursor never wraps from the oldest shot to the newest.
function stepShotRow(rows, from, direction) {
  var list = Array.isArray(rows) ? rows : []
  var step = String(direction || "older") === "newer" ? -1 : 1
  var at = clampIndex(list, from)
  for (var i = at + step; i >= 0 && i < list.length; i += step) {
    if (list[i] && list[i].kind === "shot") return i
  }
  return at
}

// How long ago the shot on the card was taken, for a card that is showing one
// from the history rather than one that was just captured. Empty when the shot is
// not in the list (a temp file, or a capture that has not been listed yet).
function shotAge(shots, path, nowMs, words) {
  var list = Array.isArray(shots) ? shots : []
  var wanted = String(path || "")
  if (!wanted) return ""
  for (var i = 0; i < list.length; i++) {
    if (String(list[i].path || "") === wanted) {
      var mtime = Number(list[i].mtime)
      if (!isFinite(mtime) || mtime < 0) return ""
      var now = isFinite(Number(nowMs)) ? Number(nowMs) : mtime
      // The shot on the card was usually taken seconds ago, and "just now" over
      // the picture is noise regardless of display language.
      if (Math.floor((now - mtime) / 1000) < 45) return ""
      return formatAge(mtime, nowMs, words)
    }
  }
  return ""
}

// The file can be removed after Copy only when it is the temporary shot this
// card still owns. A stale currentTemporary flag must never delete a saved
// history shot or a path opened from elsewhere.
function copyRemovesTemp(path, pendingTempShot, saveToDisk) {
  return saveToDisk === false && String(path || "") !== ""
    && String(path) === String(pendingTempShot || "")
}

// The clipboard backend is passed in because the row has to say what a copy will
// actually put there. Without the native helper only the image is copied, and a
// silent downgrade is how "copy and paste does not work" gets reported.
function copyDetail(clipboardBackend, words) {
  var w = resolveWords(words)
  return String(clipboardBackend || "") === "native"
    ? w.t("result.copyNativeDetail", "Image and path on the clipboard")
    : w.t("result.copyFallbackDetail", "Image only — run make native for the path")
}

function resultRows(file, clipboardBackend, words) {
  var w = resolveWords(words)
  var name = basename(file)
  return [
    { kind: "action", id: "copy", icon: ICON.copy,
      label: w.t("result.copy", "Copy"),
      detail: copyDetail(clipboardBackend, words), action: "copy" },
    { kind: "action", id: "annotate", icon: ICON.annotate,
      label: w.t("result.annotate", "Annotate"),
      detail: w.t("result.annotateDetail", "Open the shot in Omasnap"), action: "annotate" },
    { kind: "action", id: "share", icon: ICON.share,
      label: w.t("result.share", "Share…"),
      detail: w.t("result.shareDetail", "Send with LocalSend"), action: "share" },
    { kind: "action", id: "reveal", icon: ICON.reveal,
      label: w.t("result.reveal", "Reveal in Files"),
      detail: dirname(file), action: "reveal" },
    { kind: "action", id: "delete", icon: ICON.remove,
      label: w.t("result.delete", "Delete"),
      detail: name, action: "delete", urgent: true },
    { kind: "separator", id: "sep-line-result" },
    { kind: "action", id: "back", icon: ICON.back,
      label: w.t("result.back", "Back to Menu"),
      detail: w.t("result.keepFileDetail", "Keep the file"), action: "menu" }
  ]
}

function settingsRows(settings, dirs, words) {
  var s = normalizeSettings(settings)
  var w = resolveWords(words)
  // Where the files actually go: the setting when it is set, otherwise whatever
  // the Omarchy default resolves to on this machine.
  var where = dirs || {}
  var effective = String(where.effective || "")
  var fallbackDir = String(where.default || "")
  var rows = [
    // Grouped rather than one long list: what shapes the shot, what happens to it
    // afterwards, and where it goes. Headings are labels, not rows to press.
    { kind: "heading", id: "h-capture", label: w.t("settings.groupCapture", "Capture") },
    { kind: "toggle", id: "showCursor", icon: ICON.cursor,
      label: w.t("settings.showCursor", "Show cursor"),
      detail: w.t("settings.showCursorDetail", "Draw the pointer into the screenshot"),
      value: s.showCursor, action: "toggle-setting", key: "showCursor" },
    { kind: "value", id: "glaze", icon: ICON.glaze,
      label: w.t("settings.glaze", "Selection glaze"),
      detail: w.t("settings.glazeDetail", "Lift on the area being captured"),
      value: glazeLabel(s.glaze, words), action: "cycle-glaze" },
    { kind: "value", id: "dim", icon: ICON.glaze,
      label: w.t("settings.dim", "Selection dim"),
      detail: w.t("settings.dimDetail", "Darken the rest of the screen while aiming"),
      value: dimLabel(s.dim, words), action: "cycle-dim" },
    { kind: "heading", id: "h-after", label: w.t("settings.groupAfter", "After a capture") },
    { kind: "toggle", id: "copyToClipboard", icon: ICON.copy,
      label: w.t("settings.copyToClipboard", "Copy file to clipboard"),
      detail: w.t("settings.copyToClipboardDetail", "Every shot goes on the clipboard"),
      value: s.copyToClipboard, action: "toggle-setting", key: "copyToClipboard" },
    { kind: "toggle", id: "saveToDisk", icon: ICON.download,
      label: w.t("settings.saveToDisk", "Save"),
      detail: w.t("settings.saveToDiskDetail", "Off leaves a temp file behind"),
      value: s.saveToDisk, action: "toggle-setting", key: "saveToDisk" },
    { kind: "toggle", id: "showResult", icon: ICON.eye,
      label: w.t("settings.showResult", "Show action card"),
      detail: w.t("settings.showResultDetail", "Open the quick access card after a capture"),
      value: s.showResult, action: "toggle-setting", key: "showResult" },
    { kind: "toggle", id: "openAnnotate", icon: ICON.annotate,
      label: w.t("settings.openAnnotate", "Open annotate tool"),
      detail: w.t("settings.openAnnotateDetail", "Hand the shot straight to Omasnap"),
      value: s.openAnnotate, action: "toggle-setting", key: "openAnnotate" },
    { kind: "heading", id: "h-files", label: w.t("settings.groupFiles", "Files") },
    { kind: "action", id: "exportDir", icon: ICON.open,
      label: w.t("settings.exportDir", "Export folder"),
      detail: effective,
      value: s.exportDir
        ? w.t("settings.exportDirCustom", "custom")
        : w.t("settings.exportDirDefault", "default"),
      action: "choose-export-dir" },
    s.exportDir ? { kind: "action", id: "resetExportDir", icon: ICON.back,
      label: w.t("settings.resetExportDir", "Use the default folder"), detail: fallbackDir,
      action: "reset-export-dir" } : null,
    { kind: "value", id: "optimizeShots", icon: ICON.image,
      label: w.t("settings.optimizeShots", "Re-compress saved shots"),
      detail: w.t("settings.optimizeShotsDetail", "After the card is up, never in front of it"),
      value: optimizeLabel(s.optimizeShots, words), action: "cycle-optimize" },
    { kind: "toggle", id: "confirmDelete", icon: ICON.alert,
      label: w.t("settings.confirmDelete", "Confirm deletion"),
      detail: w.t("settings.confirmDeleteDetail", "Ask before a screenshot is deleted"),
      value: s.confirmDelete, action: "toggle-setting", key: "confirmDelete" },
    { kind: "value", id: "cardWidth", icon: ICON.window,
      label: w.t("settings.cardWidth", "Card width"),
      detail: w.t("settings.cardWidthDetail", "The card and its preview grow together"),
      value: cardWidthLabel(s.cardWidth, words), action: "cycle-card-width" },
    { kind: "value", id: "deleteMode", icon: ICON.trash,
      label: w.t("settings.deleteMode", "Delete to"),
      detail: w.t("settings.deleteModeDetail", "Where a deleted screenshot goes"),
      value: deleteModeLabel(s.deleteMode, words), action: "cycle-delete-mode" },
    { kind: "separator", id: "sep-line-about" },
    { kind: "action", id: "about", icon: ICON.about,
      label: w.t("settings.about", "About Snapmenu"),
      detail: w.t("settings.aboutDetail", "Version, paths and keybindings"),
      value: "v" + VERSION, action: "about" },
    { kind: "separator", id: "sep-line-settings-back" },
    { kind: "action", id: "back", icon: ICON.back,
      label: w.t("result.back", "Back to Menu"),
      detail: "Esc", action: "back" }
  ]
  return rows.filter(function (row) { return row !== null })
}

function aboutRows(state, words) {
  var s = state || {}
  var w = resolveWords(words)
  return [
    { kind: "info", id: "version", icon: ICON.about, label: "Snapmenu", value: "v" + VERSION },
    // About says what this plugin is, not how it or anything else is configured:
    // no settings, and nothing read back out of the desktop's own config. The
    // export folder lives in Settings, and the card's Reveal row opens the folder.
    { kind: "info", id: "plugin-dir", icon: ICON.settings,
      label: w.t("about.pluginDir", "Plugin folder"), value: String(s.pluginDir || "") },
    { kind: "info", id: "author", icon: ICON.author,
      label: w.t("about.authorLabel", "Author"), value: "Mathias Bogaert" },
    { kind: "info", id: "license", icon: ICON.about,
      label: w.t("about.licenseLabel", "License"), value: "MIT" },
    // A real link out, not a URL to retype: Enter opens it in the browser.
    { kind: "action", id: "github", icon: ICON.github,
      label: w.t("about.github", "GitHub"),
      detail: "github.com/analytically", action: "open-url",
      url: "https://github.com/analytically" },
    { kind: "action", id: "homepage", icon: ICON.camera,
      label: w.t("about.projectPage", "Project page"),
      detail: "github.com/analytically/snapmenu", action: "open-url",
      url: "https://github.com/analytically/snapmenu" },
    { kind: "separator", id: "sep-line-about" },
    { kind: "action", id: "back", icon: ICON.back,
      label: w.t("result.back", "Back to Menu"),
      detail: "Esc", action: "back" }
  ]
}

// --------------------------------------------------------------- navigation

// What pressing Escape (or Backspace / Left on settings & about / the back row)
// does: pop back through stages visited inside the overlay, and dismiss when at
// the root (including fresh captures and sub-stages opened directly from the
// bar dropdown or IPC).
function escapeAction(stage, stageStack) {
  var current = String(stage || "menu")
  if (current === "menu") {
    return { action: "dismiss", nextStage: "", nextStack: [] }
  }
  var stack = Array.isArray(stageStack) ? stageStack.slice() : []
  if (stack.length > 0) {
    var previous = String(stack.pop() || "menu")
    return { action: "stage", nextStage: previous, nextStack: stack }
  }
  return { action: "dismiss", nextStage: "", nextStack: [] }
}

function rowSelectable(row) {
  if (!row) return false
  if (row.kind === "separator" || row.kind === "info" || row.kind === "heading") return false
  return row.enabled === undefined || row.enabled === true
}

function clampIndex(rows, index) {
  var list = Array.isArray(rows) ? rows : []
  if (list.length === 0) return 0
  var value = Number(index)
  if (!isFinite(value)) return 0
  if (value < 0) return 0
  if (value >= list.length) return list.length - 1
  return Math.floor(value)
}

function firstEnabledIndex(rows) {
  var list = Array.isArray(rows) ? rows : []
  for (var i = 0; i < list.length; i++) {
    if (rowSelectable(list[i])) return i
  }
  return 0
}

// Nearest selectable row at or ahead of `from`, then behind it. Stops at the
// list edges rather than wrapping: a menu that jumps from the last row to the
// first on one keypress is how people capture the wrong thing.
function nearestEnabled(rows, from, direction) {
  var list = Array.isArray(rows) ? rows : []
  if (list.length === 0) return 0
  var index = clampIndex(list, from)
  var step = Number(direction) < 0 ? -1 : 1
  var i = index
  while (i >= 0 && i < list.length) {
    if (rowSelectable(list[i])) return i
    i += step
  }
  i = index - step
  while (i >= 0 && i < list.length) {
    if (rowSelectable(list[i])) return i
    i -= step
  }
  return 0
}

function nextEnabledIndex(rows, from, delta) {
  var list = Array.isArray(rows) ? rows : []
  if (list.length === 0) return 0
  var value = Number(delta)
  if (!isFinite(value) || value === 0) return nearestEnabled(list, from, 1)
  var magnitude = Math.max(1, Math.abs(Math.floor(value)))
  var target = Math.floor(Number(from) || 0) + (value < 0 ? -magnitude : magnitude)
  return nearestEnabled(list, clampIndex(list, target), value < 0 ? -1 : 1)
}

// 1-based positional shortcut (1..9 in the card) counting only rows the user
// could actually activate.
function nthEnabledIndex(rows, position) {
  var list = Array.isArray(rows) ? rows : []
  var wanted = Math.floor(Number(position))
  if (!isFinite(wanted) || wanted < 1) return -1
  var seen = 0
  for (var i = 0; i < list.length; i++) {
    if (!rowSelectable(list[i])) continue
    seen += 1
    if (seen === wanted) return i
  }
  return -1
}
