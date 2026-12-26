use std::borrow::Cow;
use std::io::{self, BufRead, Write};

use serde::{Deserialize, Serialize};

use crate::session::{Session, Steps};

pub(crate) const VERSION: i32 = 4;
pub(crate) const HELPER_VERSION: &str = env!("CARGO_PKG_VERSION_MAJOR");
const MAX_LINE: usize = 2 * 1024 * 1024;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Failure {
    pub code: &'static str,
    message: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    actual_revision: Option<String>,
}

impl Failure {
    pub const fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message, actual_revision: None }
    }

    pub const fn invalid() -> Self {
        Self::new("invalid_request", "request is invalid")
    }

    pub const fn io() -> Self {
        Self::new("io_failure", "filesystem operation failed")
    }

    pub const fn unsafe_path() -> Self {
        Self::new("unsafe_path", "path is unsafe")
    }

    pub const fn not_found() -> Self {
        Self::new("not_found", "path does not exist")
    }

    pub const fn ancestor() -> Self {
        Self::new("invalid_root", "ancestor root is invalid")
    }

    #[cfg(windows)]
    pub const fn resolution(message: &'static str) -> Self {
        Self::new("root_resolution_failed", message)
    }

    pub fn conflict(actual: String) -> Self {
        Self { actual_revision: Some(actual), ..Self::new("revision_conflict", "revision does not match") }
    }
}

const fn malformed() -> Failure {
    Failure::new("malformed_request", "request is malformed")
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct RootIdentity {
    #[serde(default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dev: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ino: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub volume_serial: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub file_index: String,
}

impl RootIdentity {
    pub fn from_native(identity: crate::platform::Identity) -> Self {
        let volume = identity.volume.to_string();
        let index = identity.index.to_string();
        if cfg!(windows) {
            Self { kind: "windows".into(), dev: String::new(), ino: String::new(), volume_serial: volume, file_index: index }
        } else {
            Self { kind: "unix".into(), dev: volume, ino: index, volume_serial: String::new(), file_index: String::new() }
        }
    }

    pub fn valid(&self) -> bool {
        match self.kind.as_str() {
            "unix" => self.volume_serial.is_empty() && self.file_index.is_empty() && decimal(&self.dev).is_some() && decimal(&self.ino).is_some(),
            "windows" => self.dev.is_empty() && self.ino.is_empty()
                && decimal(&self.volume_serial).is_some_and(|value| u32::try_from(value).is_ok())
                && decimal(&self.file_index).is_some(),
            _ => false,
        }
    }
}

fn decimal(value: &str) -> Option<u64> {
    if value.len() > 1 && value.starts_with('0') || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum EntryKind {
    File,
    Directory,
    OpaqueDirectory,
    Other,
}

#[derive(Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WalkEntry {
    pub path: String,
    // Parse the kind in cleanup so unknown kinds are invalid_request, as in Go.
    pub kind: String,
}

impl EntryKind {
    pub const fn name(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Directory => "directory",
            Self::OpaqueDirectory => "opaque-directory",
            Self::Other => "other",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        [Self::File, Self::Directory, Self::OpaqueDirectory, Self::Other].into_iter().find(|kind| kind.name() == value)
    }
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum Request {
    Open { id: String, protocol: i32, root: String, ancestor_root: String, expected_identity: RootIdentity },
    Read { id: String, protocol: i32, path: String, max_bytes: i64 },
    Observe { id: String, protocol: i32, path: String },
    Replace { id: String, protocol: i32, path: String, expected_revision: String, content_base64: String, max_bytes: i64 },
    Delete { id: String, protocol: i32, path: String, expected_revision: String },
    Append { id: String, protocol: i32, path: String, content: String, max_bytes: i64 },
    Walk { id: String, protocol: i32, path: String, max_entries: i64 },
    Cleanup { id: String, protocol: i32, files: Vec<String>, entries: Vec<WalkEntry> },
    Close { id: String, protocol: i32 },
}

#[derive(Deserialize)]
struct Base<'a> {
    id: Cow<'a, str>,
    protocol: i32,
    op: Cow<'a, str>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && !id.contains('\0')
}

fn decode(line: &[u8]) -> Result<Request, (String, Failure)> {
    #[derive(Deserialize)]
    struct Probe {
        id: String,
    }
    let line = normalize_surrogates(line);
    let id = || serde_json::from_slice::<Probe>(&line).ok().map(|probe| probe.id).filter(|id| valid_id(id)).unwrap_or_default();
    let malformed = || (id(), malformed());
    let base: Base<'_> = serde_json::from_slice(&line).map_err(|_| malformed())?;
    if !valid_id(&base.id) || base.protocol != VERSION || base.op.is_empty() {
        return Err(malformed());
    }
    match base.op.as_ref() {
        "open" | "read" | "observe" | "replace" | "delete" | "append" | "walk" | "cleanup" | "close" => {
            serde_json::from_slice(&line).map_err(|_| malformed())
        }
        _ => Err((id(), Failure::invalid())),
    }
}

// JSON.stringify emits lone UTF-16 surrogates as escapes. The Go decoder
// replaced those code units before validating path or encoding append bytes.
pub(crate) fn normalize_surrogates(line: &[u8]) -> Cow<'_, [u8]> {
    if !line.windows(2).any(|pair| pair == b"\\u") {
        return Cow::Borrowed(line);
    }
    fn code_unit(input: &[u8]) -> Option<u16> {
        let escape = input.get(..6)?;
        if &escape[..2] != b"\\u" || !escape[2..].iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(&escape[2..]).ok()?, 16).ok()
    }
    let mut encoded = Vec::with_capacity(line.len());
    let mut input = line;
    while !input.is_empty() {
        let advance = if input[0] == b'\\' && input.len() > 1 {
            match code_unit(input) {
                Some(0xd800..=0xdbff) if matches!(code_unit(&input[6..]), Some(0xdc00..=0xdfff)) => 12,
                Some(0xd800..=0xdfff) => {
                    encoded.extend_from_slice(b"\\ufffd");
                    input = &input[6..];
                    continue;
                }
                _ => 2,
            }
        } else {
            1
        };
        encoded.extend_from_slice(&input[..advance]);
        input = &input[advance..];
    }
    Cow::Owned(encoded)
}

#[derive(Serialize)]
struct Reply<'a, T> {
    id: &'a str,
    ok: bool,
    protocol: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Failure>,
}

struct GoEscapes;

impl serde_json::ser::Formatter for GoEscapes {
    fn write_string_fragment<W: ?Sized + Write>(&mut self, writer: &mut W, fragment: &str) -> io::Result<()> {
        let mut start = 0;
        for (offset, ch) in fragment.char_indices() {
            let escaped: &[u8] = match ch {
                '<' => b"\\u003c",
                '>' => b"\\u003e",
                '&' => b"\\u0026",
                '\u{2028}' => b"\\u2028",
                '\u{2029}' => b"\\u2029",
                _ => continue,
            };
            writer.write_all(&fragment.as_bytes()[start..offset])?;
            writer.write_all(escaped)?;
            start = offset + ch.len_utf8();
        }
        writer.write_all(&fragment.as_bytes()[start..])
    }
}

fn encode<T: Serialize>(reply: &Reply<'_, T>) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reply.serialize(&mut serde_json::Serializer::with_formatter(&mut bytes, GoEscapes))?;
    Ok(bytes)
}

fn write_reply<T: Serialize>(output: &mut impl Write, id: &str, result: Result<T, Failure>) -> io::Result<()> {
    let (result, error) = match result {
        Ok(result) => (Some(result), None),
        Err(error) => (None, Some(error)),
    };
    let mut bytes = encode(&Reply { id, ok: result.is_some(), protocol: VERSION, result, error })?;
    if bytes.len() > MAX_LINE {
        bytes = encode(&Reply::<()> { id, ok: false, protocol: VERSION, result: None,
            error: Some(Failure::new("response_too_large", "response exceeds the protocol limit")) })?;
    }
    bytes.push(b'\n');
    output.write_all(&bytes)?;
    output.flush()
}

fn next_line(input: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<bool> {
    line.clear();
    loop {
        let buffer = input.fill_buf()?;
        if buffer.is_empty() {
            if line.last() == Some(&b'\r') {
                line.pop();
                return Ok(true);
            }
            return Ok(!line.is_empty());
        }
        let newline = buffer.iter().position(|&byte| byte == b'\n');
        let count = newline.unwrap_or(buffer.len());
        // Go Scanner counts the delimiter toward the buffer capacity and
        // cannot consume a full limit of bytes without it.
        if line.len() + count >= MAX_LINE {
            return Err(io::Error::other("request frame too large"));
        }
        line.extend_from_slice(&buffer[..count]);
        input.consume(count + usize::from(newline.is_some()));
        if newline.is_some() {
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(true);
        }
    }
}

pub(crate) fn serve(mut input: impl BufRead, mut output: impl Write, steps: &Steps<'_>) -> io::Result<()> {
    let mut active: Option<Session<'_>> = None;
    let mut line = Vec::with_capacity(64 * 1024);
    while next_line(&mut input, &mut line)? {
        let request = match decode(&line) {
            Ok(request) => request,
            Err((id, failure)) => {
                write_reply::<()>(&mut output, &id, Err(failure))?;
                continue;
            }
        };
        let id = request.id().to_owned();
        if let Request::Open { root, ancestor_root, expected_identity, .. } = request {
            if active.is_some() {
                write_reply::<()>(&mut output, &id, Err(Failure::new("protocol_sequence", "root is already open")))?;
                continue;
            }
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Opened<'a> { identity: &'a RootIdentity, helper_version: &'static str }
            match Session::open(&root, &ancestor_root, expected_identity, steps) {
                Ok(session) => {
                    write_reply(&mut output, &id, Ok(Opened { identity: session.identity(), helper_version: HELPER_VERSION }))?;
                    active = Some(session);
                }
                Err(failure) => write_reply::<()>(&mut output, &id, Err(failure))?,
            }
            continue;
        }
        let Some(session) = &active else {
            write_reply::<()>(&mut output, &id, Err(Failure::new("protocol_sequence", "first request must open a root")))?;
            continue;
        };
        if matches!(request, Request::Close { .. }) {
            let closed = active.take().expect("active session").close();
            if let Err(error) = closed {
                let _ = write_reply::<()>(&mut output, &id, Err(Failure::io()));
                return Err(error);
            }
            #[derive(Serialize)]
            struct Closed { closed: bool }
            return write_reply(&mut output, &id, Ok(Closed { closed: true }));
        }
        write_reply(&mut output, &id, session.handle(request))?;
    }
    Err(io::Error::other("stdin ended before close"))
}

impl Request {
    fn id(&self) -> &str {
        match self {
            Self::Open { id, protocol, .. } | Self::Read { id, protocol, .. } | Self::Observe { id, protocol, .. }
            | Self::Replace { id, protocol, .. } | Self::Delete { id, protocol, .. } | Self::Append { id, protocol, .. }
            | Self::Walk { id, protocol, .. } | Self::Cleanup { id, protocol, .. } | Self::Close { id, protocol } => {
                debug_assert_eq!(*protocol, VERSION);
                id
            }
        }
    }
}
