#!/bin/bash
# snapmenu-capture.sh — take one screenshot and report it as a single JSON line.
#
#   snapmenu-capture.sh --freeze [--tmp]            freeze one monitor to a frame file
#   snapmenu-capture.sh --crop "X,Y WxH"            crop the on-screen frozen frame
#   snapmenu-capture.sh --rects                     window/monitor rects for snapping
#   snapmenu-capture.sh --mode fullscreen|previous  direct captures
#   snapmenu-capture.sh --from-clipboard            clipboard image -> file
#   snapmenu-capture.sh --delete <path>             trash (or remove) a shot
#
# Always exits 0: the caller is a long-lived shell process that has to tell a
# cancelled pick apart from a failure, and "no output" cannot say which. The
# JSON line does:
#   {"ok":true,"path":"/…/screenshot.png","width":1600,"height":900,"mode":"region","temporary":false}
#   {"ok":false,"reason":"no-previous"}
#
# Region selection is NOT done here. The shell overlay displays the frozen frame
# returned by --freeze, drags its own selection, and calls --crop while that
# frame is still on screen; grim then captures the composited output, which is
# the frozen frame pixel for pixel. That keeps the picker out of slurp and
# hyprpicker entirely — no freeze process to leak, no input grab to lose — and
# needs no image tool: grim is the only cropper.

set -o pipefail

# Everything this helper writes is screen content: freeze frames, clipboard
# snapshots and the shots themselves. Private by default — the owner can share
# a shot by sending it, other local users cannot just read it off the disk.
umask 077

OMARCHY_PATH="${OMARCHY_PATH:-/usr/share/omarchy}"

# Tools are absolute by default so an inherited PATH cannot stand in for them.
# The SNAPMENU_* overrides exist for tests (see tests/capture.test.sh), which
# point them at stubs; nothing in normal use sets them.
GRIM="${SNAPMENU_GRIM:-/usr/bin/grim}"
HYPRCTL="${SNAPMENU_HYPRCTL:-/usr/bin/hyprctl}"
WL_PASTE="${SNAPMENU_WL_PASTE:-/usr/bin/wl-paste}"
TIMEOUT_BIN="${SNAPMENU_TIMEOUT:-/usr/bin/timeout}"
# Producer-side resource limits for clipboard imports: a clipboard owner
# advertising an image MIME type controls an untrusted pipe, so cap both total
# bytes (50 MiB default) and wall-clock transfer duration (5 s default).
CLIPBOARD_MAX_BYTES="${SNAPMENU_CLIPBOARD_MAX_BYTES:-52428800}"
[[ $CLIPBOARD_MAX_BYTES =~ ^[0-9]+$ ]] && ((CLIPBOARD_MAX_BYTES > 0)) || CLIPBOARD_MAX_BYTES=52428800
CLIPBOARD_TIMEOUT="${SNAPMENU_CLIPBOARD_TIMEOUT:-5}"
[[ $CLIPBOARD_TIMEOUT =~ ^[0-9]+$ ]] && ((CLIPBOARD_TIMEOUT > 0)) || CLIPBOARD_TIMEOUT=5
CLIPBOARD_TMP=""
# The output file this run claimed and has not yet reported: removed if the run ends
# early (a deadline, a signal), so an interrupted capture leaves no empty shot behind.
CLAIMED=""
MAGICK="${SNAPMENU_MAGICK:-/usr/bin/magick}"
VIPS="${SNAPMENU_VIPS:-/usr/bin/vips}"
CONVERT="${SNAPMENU_CONVERT:-/usr/bin/convert}"
FFMPEG="${SNAPMENU_FFMPEG:-/usr/bin/ffmpeg}"
GIO="${SNAPMENU_GIO:-/usr/bin/gio}"
RM="${SNAPMENU_RM:-/usr/bin/rm}"

# Scratch space (freeze frames, last region, last shot). Overridable so a test
# never touches the real one.
STATE_DIR="${SNAPMENU_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/snapmenu}"
# The frozen frame is a full-resolution copy of the screen that lives for one
# selection, so it is written uncompressed (PPM) to the runtime directory: tmpfs,
# owner-only and gone at logout, so screen content never reaches the disk for it.
# Measured on a 2880x1800 display, grim takes 40ms for the PPM against 100ms for a
# level-1 PNG, and vips crops it in 35ms against 55ms: about 80ms off every area,
# window and smart capture. The 15MB it holds is deleted on crop or cancel.
if [[ -n ${SNAPMENU_FREEZE_DIR:-} ]]; then
  FREEZE_DIR="$SNAPMENU_FREEZE_DIR"
elif [[ -n ${XDG_RUNTIME_DIR:-} && -d $XDG_RUNTIME_DIR && -O $XDG_RUNTIME_DIR ]]; then
  FREEZE_DIR="$XDG_RUNTIME_DIR/snapmenu/freeze"
else
  FREEZE_DIR="$STATE_DIR/freeze"
fi
LAST_REGION="$STATE_DIR/last-region"
LAST_SHOT="$STATE_DIR/last-shot"

MODE=""
CROP=""
DELETE=""
FREEZE_FILE=""
OUT_DIR=""
FROM_CLIPBOARD=0
TEMP=0
WANT_FREEZE=0
WANT_RECTS=0
WANT_NO_ANIM=0
WANT_NO_SETTLE=0
PERMANENT=0
SETTLE_AREA=""
MONITOR_ORIGIN="0,0"
WANT_CURSOR=0
SCALE=""
PNG_LEVEL=""

while (($# > 0)); do
  case "$1" in
  --mode)
    MODE="${2:-}"
    shift 2
    ;;
  --crop)
    CROP="${2:-}"
    shift 2
    ;;
  --freeze-file)
    FREEZE_FILE="${2:-}"
    shift 2
    ;;
  --delete)
    DELETE="${2:-}"
    shift 2
    ;;
  --dir)
    OUT_DIR="${2:-}"
    shift 2
    ;;
  --scale)
    SCALE="${2:-}"
    shift 2
    ;;
  --optimize)
    # A shot that is already on disk: this mode re-compresses it in place, which is the
    # slow half of a capture, run after the card is up (see the branch below).
    OPTIMIZE="${2:-}"
    shift 2
    ;;
  --png-level)
    # The zlib level the shot itself is written at. The overlay passes 1 when the
    # background re-compress is on: that pass shrinks the file later, so nobody
    # waits on compression now (~120ms of a crop at level 6, ~45ms at level 1).
    # Without it every tool writes its own default.
    PNG_LEVEL="${2:-}"
    shift 2
    ;;
  --level)
    # The zlib level the re-compress uses.
    OPT_LEVEL="${2:-5}"
    shift 2
    ;;
  --from-clipboard)
    FROM_CLIPBOARD=1
    shift
    ;;
  --temp | --tmp)
    TEMP=1
    shift
    ;;
  --freeze)
    WANT_FREEZE=1
    shift
    ;;
  --rects)
    WANT_RECTS=1
    shift
    ;;
  --no-anim)
    WANT_NO_ANIM=1
    shift
    ;;
  --origin)
    # The frozen monitor's own top-left, in global coordinates. A selection is global,
    # but the frame file it is cropped from starts at the monitor, so the file crop
    # subtracts this. The grim read-back below still wants the global rectangle.
    # Kept as text: the geometry helpers are defined below this loop, so parsing it
    # here silently produced an empty value and a wrong cut.
    MONITOR_ORIGIN="${2:-0,0}"
    shift 2
    ;;
  --settle-area)
    # "X,Y WxH": the rectangle to watch for movement before freezing, for a caller
    # whose fading surface is not in the middle of the screen.
    SETTLE_AREA="${2:-}"
    shift 2
    ;;
  --permanently)
    # Skip the trash: the caller has asked for the file not to be recoverable.
    PERMANENT=1
    shift
    ;;
  --no-settle)
    # The caller has already turned the layer fade off, so nothing of ours can
    # still be drawn on screen and the probe below would be pure waiting.
    WANT_NO_SETTLE=1
    shift
    ;;
  --cursor)
    WANT_CURSOR=1
    shift
    ;;

  -h | --help)
    sed -n '2,16p' "${BASH_SOURCE[0]}"
    exit 0
    ;;
  *)
    shift
    ;;
  esac
done

emit_ok() { # path width height mode temporary source
  CLAIMED=""
  jq -cn --arg p "$1" --argjson w "${2:-0}" --argjson h "${3:-0}" --arg m "$4" \
    --argjson t "${5:-0}" --arg s "${6:-}" \
    '{ok:true,path:$p,width:$w,height:$h,mode:$m,temporary:($t==1),source:$s}'
}

# The size of the file that was actually written, not the one that was asked for: a
# cropper can clip, a scale can round, and the grim fallback reads the screen. The
# PNG header carries the truth in its IHDR, at bytes 16..24, big-endian.
png_size() { # file -> "W H", nothing when it is not a PNG
  local bytes width height
  bytes=$(od -An -tu1 -j16 -N8 -- "$1" 2>/dev/null) || return 0
  # shellcheck disable=SC2086
  set -- $bytes
  [[ $# -eq 8 ]] || return 0
  width=$(( $1 * 16777216 + $2 * 65536 + $3 * 256 + $4 ))
  height=$(( $5 * 16777216 + $6 * 65536 + $7 * 256 + $8 ))
  ((width > 0 && height > 0)) || return 0
  printf '%s %s' "$width" "$height"
}

# True when the file starts with the signature of the image type it claims to be.
image_magic_ok() { # mime file
  local head
  head=$(od -An -tx1 -N12 -- "$2" 2>/dev/null | tr -d ' \n') || return 1
  case "$1" in
  image/png) [[ $head == 89504e470d0a1a0a* ]] ;;
  image/jpeg) [[ $head == ffd8ff* ]] ;;
  image/webp) [[ $head == 52494646????????57454250 ]] ;;
  image/gif) [[ $head == 474946383[79]61* ]] ;;
  image/bmp) [[ $head == 424d* ]] ;;
  image/tiff) [[ $head == 49492a00* || $head == 4d4d002a* ]] ;;
  *) return 1 ;;
  esac
}

reported_size() { # file fallback_width fallback_height
  local size
  size=$(png_size "$1")
  if [[ -n $size ]]; then printf '%s' "$size"; else printf '%s %s' "$2" "$3"; fi
}

# Discarded shots live in their own directory; cap how many remain so claimed
# temporary shots cannot grow the state directory without bound.
prune_tmp() {
  local dir record
  dir=$(temp_dir)
  [[ -d $dir ]] || return 0
  while IFS= read -r -d '' record; do
    rm -f -- "${record#*$'\t'}" 2>/dev/null
  done < <(find "$dir" -maxdepth 1 -type f ! -name '.*' -printf '%T@\t%p\0' 2>/dev/null \
    | sort -z -rn | tail -z -n +6)
  return 0
}

emit_fail() { jq -cn --arg r "$1" '{ok:false,reason:$r}'; }

# Every external tool runs under a deadline: a compositor that stops answering, a
# hung grim or a cropper stuck on a corrupt frame must end this process, never
# leave the shell's UI waiting on it. timeout sends TERM, then KILL a second later.
bounded() { # seconds command...
  local seconds="$1"
  shift
  if [[ -x $TIMEOUT_BIN ]]; then
    "$TIMEOUT_BIN" --kill-after=1 "$seconds" "$@"
  else
    "$@"
  fi
}

# Geometry arrives on the command line and from the last-region file, and its
# numbers reach bash arithmetic, which evaluates expressions (array subscripts
# included, so a crafted value could run a command). Only plain integers pass.
geometry_ok() { [[ $1 =~ ^-?[0-9]{1,6},-?[0-9]{1,6}\ [0-9]{1,6}x[0-9]{1,6}$ ]]; }
point_ok() { [[ $1 =~ ^-?[0-9]{1,6},-?[0-9]{1,6}$ ]]; }

# The optimize pass reports the sizes it worked with, so the caller can say what it saved
# and correct the size it is showing.
emit_optimize() { # path before after saved
  jq -cn --arg p "$1" --argjson b "${2:-0}" --argjson a "${3:-0}" \
    --argjson s "${4:-false}" \
    '{ok:true,mode:"optimize",path:$p,before:$b,after:$a,saved:$s}'
}

# Only the paths that actually read pixels need grim; --delete, --rects and
# --from-clipboard must work on a box where it is missing.
require_grim() {
  [[ -x $GRIM ]] || {
    emit_fail grim-missing
    exit 0
  }
}

temp_dir() { printf '%s/tmp' "$STATE_DIR"; }

# State dirs hold screen content and may predate this umask, so ownership is
# enforced on every run, not just at creation time.
ensure_state_dir() { # dir
  mkdir -p "$1" 2>/dev/null || return 1
  chmod 700 "$1" 2>/dev/null
  return 0
}

default_dir() {
  if [[ -n ${SNAPMENU_DIR:-} ]]; then
    printf '%s' "$SNAPMENU_DIR"
    return
  fi
  if [[ -n ${OMASNAP_SCREENSHOT_DIR:-} ]]; then
    printf '%s' "$OMASNAP_SCREENSHOT_DIR"
    return
  fi
  # The Omarchy screenshot wrapper still honours this legacy override.
  if [[ -n ${OMARCHY_SCREENSHOT_DIR:-} ]]; then
    printf '%s' "$OMARCHY_SCREENSHOT_DIR"
    return
  fi

  local pictures="" user_dirs="${XDG_CONFIG_HOME:-$HOME/.config}/user-dirs.dirs"
  if [[ -f $user_dirs ]]; then
    pictures=$(sed -n 's/^XDG_PICTURES_DIR="\(.*\)"$/\1/p' "$user_dirs" | head -n1)
    pictures="${pictures/\$HOME/$HOME}"
  fi
  [[ -n $pictures ]] || pictures="$HOME/Pictures"
  printf '%s/Screenshots' "${pictures%/}"
}

target_dir() {
  if ((TEMP)); then
    ensure_state_dir "$(temp_dir)"
    temp_dir
  elif [[ -n $OUT_DIR ]]; then
    printf '%s' "$OUT_DIR"
  else
    default_dir
  fi
}

# Claims a free name by creating it empty with O_EXCL (noclobber), so two captures in
# the same second can never be handed the same file, and a failure path that removes
# "$file" only ever removes the one this run created. The writer then fills it in.
unique_path() { # dir base ext
  local dir="$1" base="$2" ext="$3" candidate counter=1
  candidate="$dir/$base.$ext"
  until (set -C && : >"$candidate") 2>/dev/null; do
    # Not a name clash (an unwritable folder, say): give up rather than spin.
    [[ -e $candidate || -L $candidate ]] || return 1
    ((counter <= 999)) || return 1
    candidate="$dir/$base-$counter.$ext"
    counter=$((counter + 1))
  done
  printf '%s' "$candidate"
}

stamp() { date +'%Y-%m-%d_%H-%M-%S'; }

remember_shot() { # path
  ensure_state_dir "$STATE_DIR"
  printf '%s\n' "$1" >"$LAST_SHOT" 2>/dev/null
}

# "X,Y WxH" -> "W H" (0 0 when the geometry is not parseable)
geom_size() {
  local geometry="$1" size w h
  size="${geometry##* }"
  w="${size%%x*}"
  h="${size##*x}"
  [[ $w =~ ^[0-9]+$ && $h =~ ^[0-9]+$ ]] || {
    w=0
    h=0
  }
  printf '%s %s' "$w" "$h"
}

# "X,Y WxH" -> "X Y"
geom_origin() {
  local geometry="$1" origin x y
  origin="${geometry%% *}"
  x="${origin%%,*}"
  y="${origin#*,}"
  [[ $x =~ ^-?[0-9]+$ && $y =~ ^-?[0-9]+$ ]] || {
    x=0
    y=0
  }
  printf '%s %s' "$x" "$y"
}

scale_px() { # logical_pixels
  # %.0f, not "+ 0.5 then truncate": a monitor left of the origin has negative
  # coordinates, and adding half a pixel before a truncating conversion rounds
  # those the wrong way (-3799.5 -> -3799 instead of -3800).
  awk -v value="$1" -v scale="$(output_scale)" 'BEGIN { printf "%.0f", value * scale }'
}

# Hyprland reports monitor/global geometry in logical layout coordinates, while
# the physical pixel size comes from width/height and the output scale. Selections
# and grim both take logical geometry, but grim writes physical pixels, so the
# captured file's dimensions are the logical ones times the output scale.
JQ_MONITORS='
  def logical_w: (.width / .scale | floor);
  def logical_h: (.height / .scale | floor);
  def as_rect($kind):
    {kind: $kind, name: (.name // ""), label: ("Screen " + (.name // "")), x: .x, y: .y,
     width: logical_w, height: logical_h, scale: .scale, pixelWidth: .width, pixelHeight: .height};
'

focused_monitor_json() {
  bounded 3 "$HYPRCTL" monitors -j 2>/dev/null | jq -c "$JQ_MONITORS"' .[] | select(.focused == true) | as_rect("monitor")'
}

output_scale() {
  if [[ -n $SCALE ]]; then
    printf '%s' "$SCALE"
    return
  fi
  local value
  value=$(bounded 3 "$HYPRCTL" monitors -j 2>/dev/null | jq -r '.[] | select(.focused == true) | .scale' 2>/dev/null)
  [[ -n $value ]] || value=1
  printf '%s' "$value"
}

# Logical geometry -> the pixel size grim actually writes.
physical_size() { # logical_width logical_height
  local width height
  width=$(scale_px "$1")
  height=$(scale_px "$2")
  printf '%s %s' "$width" "$height"
}

# Cropping the freeze file needs no image on screen, and on a fractionally
# scaled display it is the only bit-exact option: the composited route goes
# through logical pixels, so the frame is downscaled and scaled back. Neither
# ImageMagick nor ffmpeg is an Omarchy guarantee, hence the grim fallback.
crop_freeze_file() { # freeze_file out_file "X,Y WxH" width height
  local source="$1" out="$2" geometry="$3" width="$4" height="$5"
  [[ -n $source && -s $source ]] || return 1

  local origin origin_x origin_y pixel_width pixel_height pixel_x pixel_y
  read -r origin_x origin_y <<<"$(geom_origin "$geometry")"
  read -r pixel_width pixel_height <<<"$(physical_size "$width" "$height")"
  pixel_x=$(scale_px "${origin_x:-0}")
  pixel_y=$(scale_px "${origin_y:-0}")

  # libvips first: it writes the identical pixels in about half the time ImageMagick
  # takes (70ms against 130ms for a 1280x960 crop of a 2880x1800 frame), so a
  # drag-to-card round trip is that much shorter. The rest are the fallbacks.
  # Each tool's way of saying the PNG level; nothing when none was asked for.
  local vips_out="$out" level_args=() ffmpeg_level=()
  if [[ -n $PNG_LEVEL ]]; then
    vips_out="$out[compression=$PNG_LEVEL]"
    level_args=(-define "png:compression-level=$PNG_LEVEL")
    ffmpeg_level=(-compression_level "$PNG_LEVEL")
  fi
  if [[ -x $VIPS ]]; then
    # Sequential access: the crop reads the frame top to bottom once, so vips can
    # stream it instead of mapping the whole of it first.
    bounded 15 "$VIPS" crop "$source[access=sequential]" "$vips_out" \
      "$pixel_x" "$pixel_y" "$pixel_width" "$pixel_height" 2>/dev/null
  elif [[ -x $MAGICK ]]; then
    bounded 15 "$MAGICK" -define filename:literal=true "$source" -crop "${pixel_width}x${pixel_height}+${pixel_x}+${pixel_y}" \
      +repage "${level_args[@]}" "$out" 2>/dev/null
  elif [[ -x $CONVERT ]]; then
    bounded 15 "$CONVERT" -define filename:literal=true "$source" -crop "${pixel_width}x${pixel_height}+${pixel_x}+${pixel_y}" \
      +repage "${level_args[@]}" "$out" 2>/dev/null
  elif [[ -x $FFMPEG ]]; then
    bounded 15 "$FFMPEG" -v error -y -i "$source" -vf "crop=${pixel_width}:${pixel_height}:${pixel_x}:${pixel_y}" \
      "${ffmpeg_level[@]}" "$out" 2>/dev/null
  else
    return 1
  fi

  [[ -s $out ]]
}

# The freeze frame must not contain the shell's own card, so wait for the layer
# to be withdrawn instead of guessing at a sleep. Measured cost is one frame.
wait_for_layer_gone() { # namespace [timeout_ms]
  local namespace="${1:-snapmenu}" timeout_ms="${2:-800}" waited=0
  [[ -x $HYPRCTL ]] || return 0
  # Plain `hyprctl layers` and a grep, not `-j` piped into jq: this runs in the
  # latency-critical path between the click and the freeze, and a second fork
  # per attempt is pure overhead. A layer line reads
  #   Layer <id>: xywh: …, namespace: snapmenu, pid: 1234
  # so the namespace is followed by a comma, not the end of the line.
  while ((waited < timeout_ms)); do
    if ! bounded 3 "$HYPRCTL" layers 2>/dev/null | grep -qE "namespace: ${namespace}(,|\$)"; then
      return 0
    fi
    sleep 0.02
    waited=$((waited + 20))
  done
  return 0
}

freeze_to_file() { # path [output]
  local path="$1" output="${2:-}"
  mkdir -p "$(dirname -- "$path")" 2>/dev/null || return 1
  if [[ -n $output ]]; then
    bounded 5 "$GRIM" -t ppm -o "$output" "$path" 2>/dev/null || return 1
  else
    bounded 5 "$GRIM" -t ppm "$path" 2>/dev/null || return 1
  fi
  [[ -s $path ]]
}

# True when a cropper is installed, in which case the crop is cut from the frame
# file and nothing on screen can end up in it — the picker uses this to skip
# waiting for its own chrome to disappear before the crop.
have_cropper() {
  [[ -x $VIPS || -x $MAGICK || -x $CONVERT || -x $FFMPEG ]]
}

# ------------------------------------------------------------------ cursor

# Software-composited cursors are drawn into the scene, so wlr-screencopy — and
# therefore grim — bakes the pointer into the frame; hardware cursors are not
# part of the scene at all. Omarchy's own capture forces hardware cursors so the
# pointer stays out, which is also the default here; --cursor asks for the
# opposite, and a crop always forces them back off so that a frame read back off
# the screen cannot gain a second pointer at the release position.
ORIGINAL_CURSORS=""
CURSORS_CHANGED=0

apply_cursors() { # 1 = software (pointer in the frame), 0 = hardware (pointer out)
  local wanted="$1"
  [[ -x $HYPRCTL ]] || return 0
  if ((CURSORS_CHANGED == 0)); then
    ORIGINAL_CURSORS=$(bounded 3 "$HYPRCTL" getoption cursor:no_hardware_cursors -j 2>/dev/null | jq '.int // empty' 2>/dev/null)
    [[ $ORIGINAL_CURSORS =~ ^-?[0-9]+$ ]] || return 0
    CURSORS_CHANGED=1
  fi
  bounded 3 "$HYPRCTL" eval "hl.config({ cursor = { no_hardware_cursors = $wanted } })" >/dev/null 2>&1 ||
    bounded 3 "$HYPRCTL" keyword cursor:no_hardware_cursors "$wanted" >/dev/null 2>&1
}

cursors_for_capture() {
  if ((WANT_CURSOR)); then
    apply_cursors 1
  else
    apply_cursors 0
  fi
}

cursors_for_crop() { apply_cursors 0; }

restore_cursors() {
  ((CURSORS_CHANGED)) || return 0
  bounded 3 "$HYPRCTL" eval "hl.config({ cursor = { no_hardware_cursors = $ORIGINAL_CURSORS } })" >/dev/null 2>&1 ||
    bounded 3 "$HYPRCTL" keyword cursor:no_hardware_cursors "$ORIGINAL_CURSORS" >/dev/null 2>&1
  CURSORS_CHANGED=0
}
cleanup_on_exit() {
  [[ -n $CLIPBOARD_TMP ]] && rm -f -- "$CLIPBOARD_TMP" 2>/dev/null
  [[ -n $CLAIMED ]] && rm -f -- "$CLAIMED" 2>/dev/null
  restore_cursors
}
trap cleanup_on_exit EXIT
# Without these, a TERM from the shell's watchdog would kill bash outright and skip
# the EXIT trap: the cursor setting and a claimed file would be left behind.
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

# Refuse malformed geometry up front, before any of it reaches arithmetic or a tool.
if { [[ -n $CROP ]] && ! geometry_ok "$CROP"; } \
  || { [[ -n $SETTLE_AREA ]] && ! geometry_ok "$SETTLE_AREA"; } \
  || ! point_ok "$MONITOR_ORIGIN" \
  || { [[ -n $SCALE ]] && ! [[ $SCALE =~ ^[0-9]{1,3}(\.[0-9]{1,6})?$ ]]; } \
  || { [[ -n $PNG_LEVEL ]] && ! [[ $PNG_LEVEL =~ ^[0-9]$ ]]; }; then
  emit_fail bad-geometry
  exit 0
fi

# --------------------------------------------------------------- animations

# Omarchy animates layer surfaces out (layerrule layersOut, a ~200ms fade), so
# the compositor keeps drawing our own card for a moment *after* hyprctl reports
# its layer gone. A frame taken in that window has a ghost of the card in it,
# which is what the picker used to show. Turning the fade off for our namespace
# removes the window entirely; the settle probe below covers the case where the
# rule could not be applied (another compositor, or a Hyprland restart).
if ((WANT_NO_ANIM)); then
  applied=false
  if [[ -x $HYPRCTL ]]; then
    # Hyprland 0.56 and later read their config as Lua, where the legacy
    # `keyword layerrule …` form is refused; the Lua call is the supported way
    # to add a rule at runtime.
    if [[ $(bounded 3 "$HYPRCTL" eval 'hl.layer_rule({ match = { namespace = "^snapmenu$" }, no_anim = true, animation = "none" })' 2>&1) == "ok" ]]; then
      applied=true
    elif bounded 3 "$HYPRCTL" keyword layerrule "noanim,snapmenu" >/dev/null 2>&1; then
      applied=true
    fi
  fi
  jq -cn --argjson a "$applied" '{ok:true,noAnim:($a==true)}'
  exit 0
fi

# Two identical probes of the middle of the screen mean whatever was moving
# there has stopped — the card's fade, in practice. Capped, because something
# else on screen (video, an animation) may never settle.
# Two identical probes of one rectangle mean whatever was moving inside it has
# stopped. Probing the middle of the screen is not enough for everything that
# fades: a bar popout is anchored to its icon, so its fade happens in a corner and
# the middle never changes. Callers that know where their surface was pass it here.
settle_area() { # "X,Y WxH"
  local geometry="$1" prev="" now="" waited=0
  [[ -n $geometry ]] || return 0
  while ((waited < 400)); do
    now=$(bounded 2 "$GRIM" -g "$geometry" - 2>/dev/null | md5sum | cut -d' ' -f1)
    if [[ -n $prev && $now == "$prev" ]]; then
      return 0
    fi
    prev="$now"
    sleep 0.04
    waited=$((waited + 40))
  done
  return 0
}

settle_after_unmap() { # monitor x y width height
  local geometry
  geometry=$(awk -v x="$2" -v y="$3" -v w="$4" -v h="$5" \
    'BEGIN { printf "%d,%d 96x96", x + w / 2 - 48, y + h / 2 - 48 }')
  settle_area "$geometry"
}

# ------------------------------------------------------------------- rects

if ((WANT_RECTS)); then
  monitor=$(focused_monitor_json)
  if [[ -z $monitor ]]; then
    jq -cn '{ok:true,rects:[]}'
    exit 0
  fi
  workspace=$(bounded 3 "$HYPRCTL" monitors -j 2>/dev/null | jq -r '.[] | select(.focused == true) | .activeWorkspace.id')
  windows=$(bounded 3 "$HYPRCTL" clients -j 2>/dev/null | jq -c --argjson ws "${workspace:-0}" \
    '[.[] | select(.hidden != true and .workspace.id == $ws) | {kind: "window", label: (if (.title // "") != "" then .title else (.class // "") end), x: .at[0], y: .at[1], width: .size[0], height: .size[1]}] | unique')
  jq -cn --argjson monitor "$monitor" --argjson windows "${windows:-[]}" \
    '{ok:true,monitor:$monitor,rects:([$monitor] + $windows)}'
  exit 0
fi

# ------------------------------------------------------------------ freeze

if ((WANT_FREEZE)); then
  require_grim
  wait_for_layer_gone snapmenu

  monitor=$(focused_monitor_json)
  output=$(jq -r '.name // ""' <<<"$monitor" 2>/dev/null)
  if [[ -z $monitor || -z $output ]]; then
    # Without an output grim would write every monitor into one frame and the
    # overlay would then treat it as the focused one, cropping the wrong pixels.
    emit_fail no-monitor
    exit 0
  fi
  # Two identical probes and a 40ms sleep between them: on the idle path that is
  # ~130ms of waiting for a fade that cannot happen when the caller has already
  # disabled it, which is why --no-settle exists.
  if ((WANT_NO_SETTLE == 0)); then
    if [[ -n $SETTLE_AREA ]]; then
      settle_area "$SETTLE_AREA"
    else
    settle_after_unmap "$monitor" \
      "$(jq -r '.x // 0' <<<"$monitor")" "$(jq -r '.y // 0' <<<"$monitor")" \
      "$(jq -r '.width // 0' <<<"$monitor")" "$(jq -r '.height // 0' <<<"$monitor")"
    fi
  fi

  cursors_for_capture

  # A freeze frame is scratch space for one selection; keep only the newest.
  ensure_state_dir "$STATE_DIR" || {
    emit_fail write-failed
    exit 0
  }
  ensure_state_dir "$FREEZE_DIR" || {
    emit_fail write-failed
    exit 0
  }
  # Frames from before 0.6 were PNGs under the state directory, on disk.
  rm -f "$FREEZE_DIR"/freeze-*.ppm "$FREEZE_DIR"/freeze-*.png "$STATE_DIR"/freeze/freeze-*.png 2>/dev/null
  file="$FREEZE_DIR/freeze-$(stamp).ppm"
  if ! freeze_to_file "$file" "$output"; then
    emit_fail freeze-failed
    exit 0
  fi


  cropper=false
  have_cropper && cropper=true

  jq -cn --arg p "$file" --argjson m "$monitor" --argjson t "$TEMP" --argjson c "$cropper" \
    '{ok:true,mode:"freeze",path:$p,temporary:($t==1),x:$m.x,y:$m.y,width:$m.width,height:$m.height,
      cropper:$c,monitor:$m}'
  exit 0
fi

# ------------------------------------------------------------------ delete

# `gio trash` first: a screenshot deleted by mistake should be recoverable from
# the file manager's trash. A failed Trash request must leave the shot intact:
# only an explicit --permanently may unlink it.
if [[ -n $DELETE ]]; then
  if [[ ! -e $DELETE ]]; then
    jq -cn --arg p "$DELETE" '{ok:true,path:$p,mode:"missing"}'
    exit 0
  fi

  if ((PERMANENT == 0)); then
    if [[ -x $GIO ]] && bounded 10 "$GIO" trash -- "$DELETE" 2>/dev/null; then
      jq -cn --arg p "$DELETE" '{ok:true,path:$p,mode:"trash"}'
    else
      emit_fail delete-failed
    fi
    exit 0
  fi

  if "$RM" -- "$DELETE" 2>/dev/null; then
    jq -cn --arg p "$DELETE" '{ok:true,path:$p,mode:"delete"}'
    exit 0
  fi

  emit_fail delete-failed
  exit 0
fi

# -------------------------------------------------------------------- crop

if [[ -n $CROP ]]; then
  read -r width height <<<"$(geom_size "$CROP")"
  if ((width <= 0 || height <= 0)); then
    emit_fail cancelled
    exit 0
  fi

  prune_tmp
  dir=$(target_dir)
  mkdir -p "$dir" 2>/dev/null || {
    emit_fail write-failed
    exit 0
  }
  file=$(unique_path "$dir" "screenshot-$(stamp)" "png") || {
    emit_fail write-failed
    exit 0
  }
  CLAIMED="$file"

  # grim captures the composited output: the overlay is showing the frozen frame
  # and nothing of its own chrome is inside the selection, so this is a crop of
  # the freeze, at the display's native pixels. Cropping the frame file directly
  # gives the same answer bit for bit when a cropper is installed.
  # The frame file's (0,0) is the frozen monitor's top-left corner, so a crop of the
  # file is in monitor-local coordinates while the selection is global. Without this
  # the cut is shifted by origin x scale on any monitor that is not at (0,0).
  FILE_CROP="$CROP"
  read -r origin_x origin_y <<<"$(geom_origin "$MONITOR_ORIGIN")"
  origin_x="${origin_x:-0}"
  origin_y="${origin_y:-0}"
  if ((origin_x != 0 || origin_y != 0)); then
    read -r sel_x sel_y <<<"$(geom_origin "$CROP")"
    FILE_CROP="$((sel_x - origin_x)),$((sel_y - origin_y)) ${width}x${height}"
  fi
  crop_source="file"
  if ! crop_freeze_file "$FREEZE_FILE" "$file" "$FILE_CROP" "$width" "$height"; then
    # No cropper installed: read the pixels back off the composited frozen frame,
    # with the pointer forced out so it cannot be drawn in a second time.
    require_grim
    cursors_for_crop
    # Read off the composited screen: slower, and only exact because the picker hides
    # its chrome first. The caller is told, so it can say so if it matters.
    crop_source="screen"
    if ! bounded 5 "$GRIM" ${PNG_LEVEL:+-l "$PNG_LEVEL"} -g "$CROP" "$file" 2>/dev/null || [[ ! -s $file ]]; then
      rm -f "$file"
      emit_fail grim-failed
      exit 0
    fi
  fi

  ensure_state_dir "$STATE_DIR"
  printf '%s\n' "$CROP" >"$LAST_REGION" 2>/dev/null
  # SNAPMENU_KEEP_FREEZE is a debugging hook: it keeps the frame the crop came from
  # so the two can be compared by hand. The live identity suite copies the frame
  # itself while the picker waits, and does not need it.
  # Only a frame this helper wrote: --freeze-file is a path from the command line, and
  # deleting whatever it names is not this helper's business.
  if [[ $FREEZE_FILE == "$FREEZE_DIR"/freeze-* && -z ${SNAPMENU_KEEP_FREEZE:-} ]]; then
    rm -f "$FREEZE_FILE" 2>/dev/null
  fi
  remember_shot "$file"

  read -r physical_width physical_height <<<"$(physical_size "$width" "$height")"
  read -r reported_width reported_height \
    <<<"$(reported_size "$file" "$physical_width" "$physical_height")"
  emit_ok "$file" "$reported_width" "$reported_height" "${MODE:-region}" "$TEMP" "$crop_source"
  exit 0
fi

# ------------------------------------------------------------------ others

if ((FROM_CLIPBOARD)); then
  [[ -x $WL_PASTE && -x $TIMEOUT_BIN ]] || {
    emit_fail no-image
    exit 0
  }

  # Listing the types is a few bytes: it gets two seconds, so the listing and the
  # transfer together stay inside the shell's own watchdog for the import.
  types=$("$TIMEOUT_BIN" --kill-after=1 2 \
    "$WL_PASTE" --list-types 2>/dev/null | /usr/bin/head -c 65536 || true)
  mime=""
  for candidate in image/png image/jpeg image/webp image/gif image/bmp image/tiff; do
    if grep -qx "$candidate" <<<"$types"; then
      mime="$candidate"
      break
    fi
  done

  if [[ -z $mime ]]; then
    emit_fail no-image
    exit 0
  fi

  ext="${mime#image/}"
  [[ $ext == jpeg ]] && ext=jpg

  prune_tmp
  dir=$(target_dir)
  mkdir -p "$dir" 2>/dev/null || {
    emit_fail write-failed
    exit 0
  }
  file=$(unique_path "$dir" "clipboard-$(stamp)" "$ext") || {
    emit_fail write-failed
    exit 0
  }
  CLAIMED="$file"
  CLIPBOARD_TMP="$(dirname -- "$file")/.$(basename -- "$file").part"

  "$TIMEOUT_BIN" --kill-after=1 "$CLIPBOARD_TIMEOUT" \
    "$WL_PASTE" --type "$mime" 2>/dev/null \
    | /usr/bin/head -c "$((CLIPBOARD_MAX_BYTES + 1))" >"$CLIPBOARD_TMP"
  paste_rc=("${PIPESTATUS[@]}")

  size=$(stat -c '%s' -- "$CLIPBOARD_TMP" 2>/dev/null) || size=0
  [[ $size =~ ^[0-9]+$ ]] || size=0

  if ((size > CLIPBOARD_MAX_BYTES)); then
    rm -f -- "$CLIPBOARD_TMP"
    CLIPBOARD_TMP=""
    emit_fail clipboard-too-large
    exit 0
  fi

  if ((paste_rc[0] == 124 || paste_rc[0] == 137)); then
    rm -f -- "$CLIPBOARD_TMP"
    CLIPBOARD_TMP=""
    emit_fail clipboard-timeout
    exit 0
  fi

  # The bytes must be the image the clipboard owner said they were: anything else
  # would be saved under an image name and handed to the shell's image decoder.
  if ((paste_rc[0] != 0 || paste_rc[1] != 0 || size == 0)) \
    || ! image_magic_ok "$mime" "$CLIPBOARD_TMP" \
    || ! mv -f -- "$CLIPBOARD_TMP" "$file" 2>/dev/null; then
    rm -f -- "$CLIPBOARD_TMP" "$file"
    CLIPBOARD_TMP=""
    emit_fail clipboard-failed
    exit 0
  fi
  CLIPBOARD_TMP=""

  remember_shot "$file"
  read -r reported_width reported_height <<<"$(reported_size "$file" 0 0)"
  emit_ok "$file" "$reported_width" "$reported_height" "clipboard" "$TEMP"
  exit 0
fi

# --------------------------------------------------------------- optimize

# The second half of a capture. The shot is already on disk at the level grim writes
# fast, and this re-compresses it at a slower one — which is why it runs after the card
# is up rather than in front of it. The file keeps its name and its timestamp, so the
# path that is on the clipboard, the history listing, and anything the user has already
# opened keep working.
#
# A pass that cannot improve the file is not a failure: the shot exists and is correct.
if [[ -n $OPTIMIZE ]]; then
  file="$OPTIMIZE"
  if [[ ! -f $file ]]; then
    emit_fail no-file
    exit 0
  fi
  before=$(stat -c '%s' -- "$file" 2>/dev/null) || before=0
  [[ $before =~ ^[0-9]+$ ]] || before=0
  # Size, change time and inode: if any of these moves while the pass runs, the user
  # (or an editor) wrote the file in the meantime, and that version wins.
  identity=$(stat -c '%s %Z %i' -- "$file" 2>/dev/null)

  # Without ImageMagick the shot is simply left the way the capture wrote it.
  if [[ ! -x $MAGICK ]]; then
    emit_optimize "$file" "$before" "$before" false
    exit 0
  fi

  # A dot-prefixed sibling of the shot: the capture history is a listing of the export
  # folder, and no glob matches this name.
  tmp="$(dirname -- "$file")/.$(basename -- "$file").opt.png"
  level="${OPT_LEVEL:-5}"
  if ! bounded 60 "$MAGICK" -define filename:literal=true "$file" \
    -define "png:compression-level=$level" "$tmp" 2>/dev/null \
    || [[ ! -s $tmp ]]; then
    rm -f -- "$tmp" 2>/dev/null
    emit_optimize "$file" "$before" "$before" false
    exit 0
  fi
  after=$(stat -c '%s' -- "$tmp" 2>/dev/null) || after=0
  [[ $after =~ ^[0-9]+$ ]] || after=0

  # Nothing to gain: the file is already optimized, or this pass cannot beat what is
  # there. Keeping the shot that exists is what stops every capture from rewriting a file
  # it cannot improve.
  if ((after == 0 || after >= before)); then
    rm -f -- "$tmp" 2>/dev/null
    emit_optimize "$file" "$before" "$before" false
    exit 0
  fi

  # Deleted while this ran: the rename below is what publishes the file, so the check has
  # to be here and not at the top — otherwise a shot the user threw away comes back.
  if [[ ! -f $file ]]; then
    rm -f -- "$tmp" 2>/dev/null
    emit_fail gone
    exit 0
  fi
  if [[ $(stat -c '%s %Z %i' -- "$file" 2>/dev/null) != "$identity" ]]; then
    rm -f -- "$tmp" 2>/dev/null
    emit_optimize "$file" "$before" "$before" false
    exit 0
  fi

  # The filename carries the moment the shot was taken and the listing is sorted by this,
  # so the second stage must not make an older shot look newer.
  touch -r "$file" "$tmp" 2>/dev/null || true
  if ! mv -f -- "$tmp" "$file" 2>/dev/null; then
    rm -f -- "$tmp" 2>/dev/null
    emit_fail optimize-failed
    exit 0
  fi
  emit_optimize "$file" "$before" "$after" true
  exit 0
fi

# fullscreen and previous go straight through grim: no overlay, no freeze.
geometry=""
case "$MODE" in
fullscreen | previous)
  monitor=$(focused_monitor_json)
  if [[ -z $monitor ]]; then
    emit_fail no-monitor
    exit 0
  fi

  if [[ $MODE == previous ]]; then
    geometry=$(head -c 64 -- "$LAST_REGION" 2>/dev/null | head -n 1 || true)
    if [[ -z $geometry ]] || ! geometry_ok "$geometry"; then
      emit_fail no-previous
      exit 0
    fi
  else
    geometry=$(jq -r '"\(.x),\(.y) \(.width)x\(.height)"' <<<"$monitor")
  fi
  ;;
"")
  emit_fail "no-request"
  exit 0
  ;;
*)
  emit_fail "unknown-mode:$MODE"
  exit 0
  ;;
esac

read -r width height <<<"$(geom_size "$geometry")"
require_grim
prune_tmp

# Our own surfaces are on screen when this runs: the menu this was chosen from is
# still unmapping, and shooting now bakes it into the picture. The freeze path waits
# for the layer before it captures; this path has to as well, or the grace period the
# overlay used to sleep through is all that stood between the menu and the shot.
wait_for_layer_gone snapmenu
if [[ -n $SETTLE_AREA ]]; then
  # A capture started from the bar dropdown: that popout is Omarchy's own full-screen
  # layer, which fades out, so watching our namespace is not enough.
  settle_area "$SETTLE_AREA"
fi

cursors_for_capture
dir=$(target_dir)
mkdir -p "$dir" 2>/dev/null || {
  emit_fail write-failed
  exit 0
}
file=$(unique_path "$dir" "screenshot-$(stamp)" "png") || {
  emit_fail write-failed
  exit 0
}
CLAIMED="$file"

if ! bounded 5 "$GRIM" ${PNG_LEVEL:+-l "$PNG_LEVEL"} -g "$geometry" "$file" 2>/dev/null || [[ ! -s $file ]]; then
  rm -f "$file"
  emit_fail grim-failed
  exit 0
fi

remember_shot "$file"
read -r physical_width physical_height <<<"$(physical_size "$width" "$height")"
read -r reported_width reported_height \
  <<<"$(reported_size "$file" "$physical_width" "$physical_height")"
emit_ok "$file" "$reported_width" "$reported_height" "$MODE" "$TEMP" "screen"
exit 0
