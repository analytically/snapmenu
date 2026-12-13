//! Own the clipboard selection for one screenshot, offering several
//! representations of it.
//!
//! `wl-copy` advertises one MIME type per invocation — passing --type twice
//! keeps only the last — so a copy had to be either the image or the path. A
//! Wayland selection can carry several representations at once and the paster
//! picks the one it understands, which is what this offers:
//!
//!   image/png                       the shot            (agents, chat, editors)
//!   text/plain                      the real path       (shells, codex -i)
//!   text/uri-list                   a snapshot file     (file managers, chat)
//!   x-special/gnome-copied-files    the same, for Nautilus
//!   application/x-kde-cutselection  and for Dolphin
//!
//! The file representations point at a *snapshot*, never at the shot itself: an
//! edit, a rename or a delete of the original must not leave a pasted file
//! dangling. The path stays the real one, because that is what a command wants.
//!
//! Written against `zwlr_data_control_v1` directly, so no toolkit is involved
//! and the compositor's `cancelled` event ends ownership — no polling.
//!
//!   snapmenu-clipboard <image-path>
//!   snapmenu-clipboard <image-path> --path-only
//!   snapmenu-clipboard <image-path> --temporary

use std::env;
use std::fs::{self, File};
use std::io::Read;
use std::os::fd::OwnedFd;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
use rustix::io::Errno;

use wayland_client::event_created_child;
use wayland_client::globals::{GlobalListContents, registry_queue_init};
use wayland_client::protocol::{wl_registry, wl_seat};
use wayland_client::{Connection, Dispatch, QueueHandle};
use wayland_protocols_wlr::data_control::v1::client::zwlr_data_control_device_v1::{
    EVT_DATA_OFFER_OPCODE, EVT_SELECTION_OPCODE, Event as DeviceEvent, ZwlrDataControlDeviceV1,
};
use wayland_protocols_wlr::data_control::v1::client::zwlr_data_control_manager_v1::{
    Event as ManagerEvent, ZwlrDataControlManagerV1,
};
use wayland_protocols_wlr::data_control::v1::client::zwlr_data_control_offer_v1::{
    Event as OfferEvent, ZwlrDataControlOfferV1,
};
use wayland_protocols_wlr::data_control::v1::client::zwlr_data_control_source_v1::{
    Event as SourceEvent, ZwlrDataControlSourceV1,
};

/// How many snapshots to keep around. A pasted file should stay available for
/// long enough to be used, without the directory growing forever.
const SNAPSHOTS_KEPT: usize = 10;

/// The largest image this helper will hold. A screenshot of an 8K display is a few
/// tens of megabytes; anything past this is not a shot, and it would sit in memory
/// for as long as the selection lives.
const MAX_SOURCE_BYTES: u64 = 128 * 1024 * 1024;

/// How long a paste may make no progress before it is abandoned. A paster that
/// asks for the image and never reads it must not hold anything up for long.
const SEND_STALL: Duration = Duration::from_secs(5);

/// Pastes served at once. Each runs on its own thread so a stalled one never
/// blocks the event loop (and with it `cancelled`, and every other paste).
const MAX_CONCURRENT_SENDS: usize = 8;

static ACTIVE_SENDS: AtomicUsize = AtomicUsize::new(0);

struct Clipboard {
    image_mime: &'static str,
    image: Arc<[u8]>,
    path: Option<String>,
    uri: String,
    gnome: String,
    finished: bool,
}

impl Clipboard {
    fn payload(&self, mime: &str) -> Option<Arc<[u8]>> {
        match mime {
            m if m == self.image_mime && !self.image.is_empty() => Some(Arc::clone(&self.image)),
            "text/plain" => self.path.as_ref().map(|path| Arc::from(path.as_bytes())),
            "text/uri-list" => Some(Arc::from(self.uri.as_bytes())),
            "x-special/gnome-copied-files" => Some(Arc::from(self.gnome.as_bytes())),
            "application/x-kde-cutselection" => Some(Arc::from(b"0".as_slice())),
            _ => None,
        }
    }

    fn send(&self, mime: &str, fd: OwnedFd) {
        let Some(bytes) = self.payload(mime) else {
            return;
        };
        // Past the cap the request is dropped: closing the fd tells the paster
        // there is nothing, instead of queueing work behind stalled readers.
        if ACTIVE_SENDS.fetch_add(1, Ordering::SeqCst) >= MAX_CONCURRENT_SENDS {
            ACTIVE_SENDS.fetch_sub(1, Ordering::SeqCst);
            return;
        }
        let spawned = thread::Builder::new()
            .name("send".into())
            .stack_size(64 * 1024)
            .spawn(move || {
                // A pasting client that goes away must not kill the owner, so write
                // errors (EPIPE included, since Rust ignores SIGPIPE) are not fatal.
                let _ = write_with_deadline(fd, &bytes, SEND_STALL);
                ACTIVE_SENDS.fetch_sub(1, Ordering::SeqCst);
            });
        if spawned.is_err() {
            ACTIVE_SENDS.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// Write all of `bytes` to `fd`, giving up once the reader has made no progress
/// for `stall`. The fd is switched to non-blocking so a reader that stops reading
/// costs a poll timeout, not a thread blocked in write(2) forever.
fn write_with_deadline(fd: OwnedFd, bytes: &[u8], stall: Duration) -> rustix::io::Result<()> {
    let flags = fcntl_getfl(&fd)?;
    fcntl_setfl(&fd, flags | OFlags::NONBLOCK)?;
    let mut written = 0;
    let mut last_progress = Instant::now();
    while written < bytes.len() {
        match rustix::io::write(&fd, &bytes[written..]) {
            Ok(0) => return Err(Errno::PIPE),
            Ok(count) => {
                written += count;
                last_progress = Instant::now();
            }
            Err(Errno::INTR) => {}
            Err(Errno::AGAIN) => {
                let left = stall.saturating_sub(last_progress.elapsed());
                if left.is_zero() {
                    return Err(Errno::TIMEDOUT);
                }
                let timeout = Timespec::try_from(left).unwrap_or(Timespec {
                    tv_sec: 1,
                    tv_nsec: 0,
                });
                let mut fds = [PollFd::new(&fd, PollFlags::OUT)];
                match poll(&mut fds, Some(&timeout)) {
                    Ok(_) | Err(Errno::INTR) => {}
                    Err(error) => return Err(error),
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

impl Dispatch<ZwlrDataControlSourceV1, ()> for Clipboard {
    fn event(
        state: &mut Self,
        _source: &ZwlrDataControlSourceV1,
        event: SourceEvent,
        _data: &(),
        _conn: &Connection,
        _handle: &QueueHandle<Self>,
    ) {
        match event {
            SourceEvent::Send { mime_type, fd } => state.send(&mime_type, fd),
            // Some other client took the selection: ownership is over.
            SourceEvent::Cancelled => state.finished = true,
            _ => {}
        }
    }
}

impl Dispatch<ZwlrDataControlDeviceV1, ()> for Clipboard {
    fn event(
        state: &mut Self,
        _device: &ZwlrDataControlDeviceV1,
        event: DeviceEvent,
        _data: &(),
        _conn: &Connection,
        _handle: &QueueHandle<Self>,
    ) {
        match event {
            DeviceEvent::Finished => state.finished = true,
            // Offers from other clients are of no interest: this process only
            // serves its own selection. Destroy incoming offer objects so primary
            // selection traffic while we hold the clipboard does not accumulate IDs.
            DeviceEvent::DataOffer { id } => id.destroy(),
            _ => {}
        }
    }

    event_created_child!(Clipboard, ZwlrDataControlDeviceV1, [
        EVT_DATA_OFFER_OPCODE => (ZwlrDataControlOfferV1, ()),
        EVT_SELECTION_OPCODE => (ZwlrDataControlOfferV1, ()),
    ]);
}

impl Dispatch<ZwlrDataControlOfferV1, ()> for Clipboard {
    fn event(
        _state: &mut Self,
        _offer: &ZwlrDataControlOfferV1,
        _event: OfferEvent,
        _data: &(),
        _conn: &Connection,
        _handle: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<ZwlrDataControlManagerV1, ()> for Clipboard {
    fn event(
        _state: &mut Self,
        _manager: &ZwlrDataControlManagerV1,
        _event: ManagerEvent,
        _data: &(),
        _conn: &Connection,
        _handle: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<wl_seat::WlSeat, ()> for Clipboard {
    fn event(
        _state: &mut Self,
        _seat: &wl_seat::WlSeat,
        _event: wl_seat::Event,
        _data: &(),
        _conn: &Connection,
        _handle: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for Clipboard {
    fn event(
        _state: &mut Self,
        _registry: &wl_registry::WlRegistry,
        _event: wl_registry::Event,
        _data: &GlobalListContents,
        _conn: &Connection,
        _handle: &QueueHandle<Self>,
    ) {
    }
}

/// The user's own state directory. There is no shared fallback (a world-writable
/// /tmp would put screen content where other users can see the names, and race
/// for them): without one, the file representations are simply not offered.
fn state_home() -> Option<PathBuf> {
    env::var_os("XDG_STATE_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("HOME")
                .filter(|value| !value.is_empty())
                .map(|home| PathBuf::from(home).join(".local/state"))
        })
}

/// A copy of the shot for the file representations, so the pasted file cannot
/// dangle when the original is edited, renamed or deleted.
fn snapshot(source: &Path, data: &[u8]) -> std::io::Result<PathBuf> {
    let root = state_home()
        .ok_or_else(|| std::io::Error::other("no state directory"))?
        .join("snapmenu/clipboard");
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    let folder = root.join(format!("{stamp}-{}", std::process::id()));
    // Screen content: the snapshot tree is owner-only whatever the umask is,
    // and a tree created by an older run (or another tool) is corrected too.
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true).mode(0o700);
    builder.create(&folder)?;
    let _ = fs::set_permissions(&root, fs::Permissions::from_mode(0o700));
    let name = source
        .file_name()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("screenshot.png"));
    let target = folder.join(name);
    fs::write(&target, data)?;
    fs::set_permissions(&target, fs::Permissions::from_mode(0o600))?;
    prune(&root, SNAPSHOTS_KEPT);
    Ok(target)
}

/// Keep the newest snapshots, by the timestamp in their directory name.
fn prune(root: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut folders: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    folders.sort();
    while folders.len() > keep {
        let oldest = folders.remove(0);
        let _ = fs::remove_dir_all(oldest);
    }
}

/// `file:///…`, with everything outside the URI's unreserved set percent-encoded
/// (a screenshot in `~/My Pictures` has to survive the trip).
fn file_uri(path: &Path) -> String {
    let mut uri = String::from("file://");
    for byte in path.to_string_lossy().bytes() {
        let plain =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/');
        if plain {
            uri.push(byte as char);
        } else {
            uri.push_str(&format!("%{byte:02X}"));
        }
    }
    uri
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        return Err("usage: snapmenu-clipboard <image-path> [--path-only] [--temporary]".into());
    }
    let flags = &args[2..];
    let path_only = flags.iter().any(|flag| flag == "--path-only");
    let temporary = flags.iter().any(|flag| flag == "--temporary");

    let source = PathBuf::from(&args[1]);
    let source = source.canonicalize().unwrap_or(source);
    let data = read_bounded(&source, MAX_SOURCE_BYTES)
        .map_err(|error| format!("{}: {error}", source.display()))?;
    let image_mime = detect_image_mime(&source, &data);

    // The file representations come from the snapshot; text/plain keeps the
    // real path, unless the shot is temporary and the file is about to go.
    let snapshot_path = if path_only {
        None
    } else {
        snapshot(&source, &data).ok()
    };
    let uri = snapshot_path
        .as_ref()
        .map(|path| format!("{}\r\n", file_uri(path)))
        .unwrap_or_default();
    let gnome = snapshot_path
        .as_ref()
        .map(|path| format!("copy\n{}", file_uri(path)))
        .unwrap_or_default();

    // The temporary source is deleted once the clipboard has actually taken the
    // selection — further down, after the Wayland handshake. Deleting it here meant a
    // failed handshake lost the file, left nothing on the clipboard, and still
    // reported success to the caller.
    let state = Clipboard {
        image_mime,
        image: if path_only {
            Arc::from(Vec::new())
        } else {
            Arc::from(data)
        },
        path: if temporary {
            None
        } else {
            Some(source.display().to_string())
        },
        uri,
        gnome,
        finished: false,
    };
    // A clipboard with nothing on it would be worse than none at all.
    if state.path.is_none() && state.uri.is_empty() && state.image.is_empty() {
        return Err("nothing to copy".into());
    }

    let mut state = state;
    let connection =
        Connection::connect_to_env().map_err(|error| format!("no Wayland session: {error}"))?;
    let (globals, mut queue) = registry_queue_init::<Clipboard>(&connection)
        .map_err(|error| format!("registry: {error}"))?;
    let qh = queue.handle();
    // v1 is enough: primary selection is not something this helper serves.
    let manager: ZwlrDataControlManagerV1 = globals
        .bind(&qh, 1..=1, ())
        .map_err(|_| "the compositor does not offer wlr-data-control".to_string())?;
    let seat: wl_seat::WlSeat = globals
        .bind(&qh, 1..=1, ())
        .map_err(|error| format!("seat: {error}"))?;

    let source_object = manager.create_data_source(&qh, ());
    if !path_only {
        source_object.offer(state.image_mime.into());
    }
    if state.path.is_some() {
        source_object.offer("text/plain".into());
    }
    if !state.uri.is_empty() {
        for mime in [
            "text/uri-list",
            "x-special/gnome-copied-files",
            "application/x-kde-cutselection",
        ] {
            source_object.offer(mime.into());
        }
    }

    let device = manager.get_data_device(&seat, &qh, ());
    device.set_selection(Some(&source_object));
    queue
        .roundtrip(&mut state)
        .map_err(|error| format!("roundtrip: {error}"))?;
    if temporary {
        // Only now is the selection really ours: every step that can fail (the
        // session, the protocol, the seat, the handshake) has succeeded, so the
        // temporary file can go without the shot being lost.
        let _ = fs::remove_file(&source);
    }

    while !state.finished {
        if queue.blocking_dispatch(&mut state).is_err() {
            break;
        }
    }
    // A paste that started before the selection moved on still gets its bytes:
    // exiting now would cut it short. Each send gives up on its own once stalled.
    let draining = Instant::now();
    while ACTIVE_SENDS.load(Ordering::SeqCst) > 0 && draining.elapsed() < SEND_STALL * 2 {
        thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

/// Read a whole file, refusing one larger than `limit` without reading it all.
fn read_bounded(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    let file = File::open(path)?;
    let mut data = Vec::new();
    file.take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 > limit {
        return Err(std::io::Error::other(
            "larger than the clipboard helper takes",
        ));
    }
    Ok(data)
}

fn detect_image_mime(path: &Path, data: &[u8]) -> &'static str {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "image/png";
    }
    if data.starts_with(b"\xff\xd8\xff") {
        return "image/jpeg";
    }
    if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return "image/webp";
    }
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if data.starts_with(b"BM") {
        return "image/bmp";
    }
    if data.starts_with(b"II*\x00") || data.starts_with(b"MM\x00*") {
        return "image/tiff";
    }

    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        Some("tiff" | "tif") => "image/tiff",
        _ => "image/png",
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("snapmenu-clipboard: {message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_magic_headers_before_extensions() {
        assert_eq!(
            detect_image_mime(Path::new("shot.jpg"), b"\x89PNG\r\n\x1a\nrest"),
            "image/png"
        );
        assert_eq!(
            detect_image_mime(Path::new("shot.png"), b"\xff\xd8\xff\xe0jpeg"),
            "image/jpeg"
        );
        assert_eq!(
            detect_image_mime(Path::new("shot.png"), b"RIFF\x24\x00\x00\x00WEBPVP8 "),
            "image/webp"
        );
        assert_eq!(
            detect_image_mime(Path::new("shot.png"), b"GIF89a..."),
            "image/gif"
        );
        assert_eq!(
            detect_image_mime(Path::new("shot.png"), b"BM\x36\x00\x00\x00"),
            "image/bmp"
        );
        assert_eq!(
            detect_image_mime(Path::new("shot.png"), b"II*\x00\x08\x00"),
            "image/tiff"
        );
        assert_eq!(
            detect_image_mime(Path::new("shot.png"), b"MM\x00*\x00\x08"),
            "image/tiff"
        );
    }

    #[test]
    fn falls_back_to_extension_then_png() {
        assert_eq!(
            detect_image_mime(Path::new("photo.jpg"), b"stub"),
            "image/jpeg"
        );
        assert_eq!(
            detect_image_mime(Path::new("photo.JPEG"), b"stub"),
            "image/jpeg"
        );
        assert_eq!(
            detect_image_mime(Path::new("clip.webp"), b"stub"),
            "image/webp"
        );
        assert_eq!(
            detect_image_mime(Path::new("anim.gif"), b"stub"),
            "image/gif"
        );
        assert_eq!(
            detect_image_mime(Path::new("raw.bmp"), b"stub"),
            "image/bmp"
        );
        assert_eq!(
            detect_image_mime(Path::new("scan.tiff"), b"stub"),
            "image/tiff"
        );
        assert_eq!(
            detect_image_mime(Path::new("scan.tif"), b"stub"),
            "image/tiff"
        );
        assert_eq!(
            detect_image_mime(Path::new("unknown"), b"stub"),
            "image/png"
        );
    }

    #[test]
    fn file_uri_percent_encodes_spaces_and_unicode() {
        assert_eq!(
            file_uri(Path::new("/home/me/My Pictures/shot 1.jpg")),
            "file:///home/me/My%20Pictures/shot%201.jpg"
        );
    }

    #[test]
    fn payload_serves_detected_image_mime_only() {
        let clip = Clipboard {
            image_mime: "image/jpeg",
            image: Arc::from(b"\xff\xd8\xff\xe0".as_slice()),
            path: Some("/tmp/photo.jpg".into()),
            uri: "file:///tmp/photo.jpg\r\n".into(),
            gnome: "copy\nfile:///tmp/photo.jpg".into(),
            finished: false,
        };
        assert_eq!(
            clip.payload("image/jpeg").as_deref(),
            Some(b"\xff\xd8\xff\xe0".as_slice())
        );
        assert_eq!(clip.payload("image/png"), None);
        assert_eq!(
            clip.payload("text/plain").as_deref(),
            Some(b"/tmp/photo.jpg".as_slice())
        );
    }

    #[test]
    fn a_reader_that_never_reads_is_abandoned() {
        let (reader, writer) = rustix::pipe::pipe().unwrap();
        // Far more than a pipe buffers, and nobody reads it.
        let bytes = vec![0u8; 4 * 1024 * 1024];
        let started = Instant::now();
        let result = write_with_deadline(writer, &bytes, Duration::from_millis(200));
        assert_eq!(result, Err(Errno::TIMEDOUT));
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(reader);
    }

    #[test]
    fn a_reader_that_reads_gets_everything() {
        let (reader, writer) = rustix::pipe::pipe().unwrap();
        let bytes: Vec<u8> = (0..3 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
        let expected = bytes.clone();
        let drain = thread::spawn(move || {
            let mut out = Vec::new();
            File::from(reader).read_to_end(&mut out).unwrap();
            out
        });
        write_with_deadline(writer, &bytes, Duration::from_secs(2)).unwrap();
        assert_eq!(drain.join().unwrap(), expected);
    }

    #[test]
    fn an_oversized_source_is_refused() {
        let dir = env::temp_dir().join(format!("snapmenu-clip-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("big.png");
        fs::write(&file, vec![1u8; 2048]).unwrap();
        assert!(read_bounded(&file, 1024).is_err());
        assert_eq!(read_bounded(&file, 2048).unwrap().len(), 2048);
        let _ = fs::remove_dir_all(&dir);
    }
}
