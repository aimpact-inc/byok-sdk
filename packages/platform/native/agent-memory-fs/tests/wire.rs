use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const EMPTY: &str = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const BUFFER: usize = 2 * 1024 * 1024;
const MAX_FILE: usize = 256 * 1024;
const MAX_LOG: usize = 1024 * 1024;

fn helper() -> Command {
    let binary = std::env::var_os("BYOK_NATIVE_TEST_BINARY")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_byok-agent-memory-fs").into());
    let mut command = Command::new(binary);
    command.env_clear();
    command
}

struct Process {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Process {
    fn start() -> Self {
        let mut child = helper().arg("serve").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        Self { input: child.stdin.take(), output: BufReader::new(child.stdout.take().unwrap()), child }
    }

    fn raw(&mut self, frame: &[u8]) -> Vec<u8> {
        self.input.as_mut().unwrap().write_all(frame).unwrap();
        let mut reply = Vec::new();
        assert!(self.output.read_until(b'\n', &mut reply).unwrap() > 0);
        assert_eq!(reply.last(), Some(&b'\n'));
        assert!(reply.len() <= BUFFER + 1);
        reply
    }

    fn send(&mut self, request: Value) -> Value {
        let mut frame = serde_json::to_vec(&request).unwrap();
        frame.push(b'\n');
        serde_json::from_slice(&self.raw(&frame)).unwrap()
    }

    fn open(&mut self, home: &Path) -> Value {
        self.send(open_request(home))
    }

    fn close(mut self) {
        assert_eq!(self.raw(b"{\"id\":\"close\",\"op\":\"close\",\"protocol\":4}\n"),
            b"{\"id\":\"close\",\"ok\":true,\"protocol\":4,\"result\":{\"closed\":true}}\n");
        self.input.take();
        assert!(self.child.wait().unwrap().success());
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn temp_home() -> (tempfile::TempDir, std::path::PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(temp.path()).unwrap().join("home");
    fs::create_dir_all(home.join("notes")).unwrap();
    fs::write(home.join("MEMORY.md"), "memory").unwrap();
    (temp, home)
}

#[cfg(target_os = "macos")]
fn identity(home: &Path) -> Value {
    use std::os::unix::fs::MetadataExt;
    let info = fs::metadata(home).unwrap();
    json!({"kind":"unix","dev":(info.dev() as i32 as u64).to_string(),"ino":info.ino().to_string()})
}

#[cfg(windows)]
fn identity(home: &Path) -> Value {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem as win;
    let file = fs::OpenOptions::new().read(true).custom_flags(win::FILE_FLAG_BACKUP_SEMANTICS).open(home).unwrap();
    let mut info = win::BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: test fixture's directory handle and writable metadata struct are live.
    assert_ne!(unsafe { win::GetFileInformationByHandle(file.as_raw_handle(), &mut info) }, 0);
    let index = u64::from(info.nFileIndexHigh) << 32 | u64::from(info.nFileIndexLow);
    json!({"kind":"windows","volumeSerial":info.dwVolumeSerialNumber.to_string(),"fileIndex":index.to_string()})
}

fn open_request(home: &Path) -> Value {
    json!({"id":"open","op":"open","protocol":4,"root":home,"ancestorRoot":home.parent().unwrap(),"expectedIdentity":identity(home)})
}

fn opened(home: &Path) -> Process {
    let mut process = Process::start();
    assert_eq!(success(process.open(home))["identity"], identity(home));
    process
}

fn success(reply: Value) -> Value {
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["protocol"], 4);
    assert!(reply.get("error").is_none());
    reply["result"].clone()
}

fn refusal(reply: Value, code: &str) -> Value {
    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(reply["protocol"], 4);
    assert_eq!(reply["error"]["code"], code, "{reply}");
    assert!(reply.get("result").is_none());
    reply["error"].clone()
}

fn replace(path: &str, content: &[u8], revision: &str, limit: usize) -> Value {
    json!({"id":"replace","protocol":4,"op":"replace","path":path,"expectedRevision":revision,
        "contentBase64":STANDARD_NO_PAD.encode(content),"maxBytes":limit})
}

fn read(path: &str, limit: usize) -> Value {
    json!({"id":"read","protocol":4,"op":"read","path":path,"maxBytes":limit})
}

fn delete(path: &str, expected: &str) -> Value {
    json!({"id":"delete","protocol":4,"op":"delete","path":path,"expectedRevision":expected})
}

fn revision(bytes: &[u8]) -> String {
    use std::fmt::Write;
    Sha256::digest(bytes).iter().fold("sha256:".to_owned(), |mut revision, byte| {
        write!(revision, "{byte:02x}").unwrap();
        revision
    })
}

#[test]
fn version_and_open_protocol() {
    let version = helper().arg("--version").output().unwrap();
    assert!(version.status.success());
    assert_eq!(version.stdout, b"5\n");
    assert!(version.stderr.is_empty());
    let (_temp, home) = temp_home();
    let mut process = Process::start();
    let request = format!("{}\n", open_request(&home));
    let identity = identity(&home);
    let identity = if cfg!(windows) {
        format!(r#"{{"kind":"windows","volumeSerial":{},"fileIndex":{}}}"#, identity["volumeSerial"], identity["fileIndex"])
    } else {
        format!(r#"{{"kind":"unix","dev":{},"ino":{}}}"#, identity["dev"], identity["ino"])
    };
    assert_eq!(process.raw(request.as_bytes()), format!("{{\"id\":\"open\",\"ok\":true,\"protocol\":4,\"result\":{{\"identity\":{identity},\"helperVersion\":\"5\"}}}}\n").as_bytes());
    refusal(process.open(&home), "protocol_sequence");
    process.close();
}

#[test]
fn malformed_request_vectors_are_bounded_and_redacted() {
    let mut process = Process::start();
    // Go 1.26.5 encoding/json/encode.go:1012-1015 emits short escapes for backspace and form feed.
    assert_eq!(process.raw(br#"{"id":"<>&\u2028\u2029\u0008\u000c","protocol":3,"op":"open","content":"private"}
"#), br#"{"id":"\u003c\u003e\u0026\u2028\u2029\b\f","ok":false,"protocol":4,"error":{"code":"malformed_request","message":"request is malformed"}}
"#);
    for body in [r#"{"id":"test","protocol":4,"op":"open","root":"absolute","ancestorRoot":"absolute","content":"private"}"#,
        r#"{"id":"test","protocol":4,"op":"read","path":"private","maxBytes":null}"#,
        r#"{"id":"test","protocol":4,"op":"read","path":"private","maxBytes":1,"maxBytes":2}"#,
        r#"{"id":"test","protocol":4,"op":"read","path":"private","MaxBytes":1}"#] {
        assert_eq!(process.raw(format!("{body}\r\n").as_bytes()), b"{\"id\":\"test\",\"ok\":false,\"protocol\":4,\"error\":{\"code\":\"malformed_request\",\"message\":\"request is malformed\"}}\n");
    }
    assert_eq!(process.raw(b"{\"id\":\"test\",\"protocol\":4,\"op\":\"no-such-op\"}\n"), b"{\"id\":\"test\",\"ok\":false,\"protocol\":4,\"error\":{\"code\":\"invalid_request\",\"message\":\"request is invalid\"}}\n");
    refusal(process.send(read("MEMORY.md", 4)), "protocol_sequence");
    let (_temp, home) = temp_home();
    success(process.open(&home));
    process.close();
}

#[test]
fn request_frame_limit_and_unterminated_last_token() {
    let mut process = Process::start();
    let mut padded = br#"{"id":"test","protocol":4,"op":"close"}"#.to_vec();
    padded.resize(BUFFER - 1, b' ');
    padded.push(b'\n');
    let reply: Value = serde_json::from_slice(&process.raw(&padded)).unwrap();
    refusal(reply, "protocol_sequence");
    padded.insert(BUFFER - 1, b' ');
    // The helper exits as soon as it reads past the frame limit, which can close stdin mid-write.
    if let Err(error) = process.input.take().unwrap().write_all(&padded) {
        assert_eq!(error.kind(), ErrorKind::BrokenPipe, "unexpected write failure: {error}");
    }
    assert!(!process.child.wait().unwrap().success());

    let (_temp, home) = temp_home();
    let mut process = opened(&home);
    process.input.take().unwrap().write_all(br#"{"id":"close","protocol":4,"op":"close"}"#).unwrap();
    let mut reply = String::new();
    process.output.read_line(&mut reply).unwrap();
    assert_eq!(reply, "{\"id\":\"close\",\"ok\":true,\"protocol\":4,\"result\":{\"closed\":true}}\n");
    assert!(process.child.wait().unwrap().success());
}

#[test]
fn protocol_four_requires_explicit_ancestor() {
    let (_temp, home) = temp_home();
    let base = open_request(&home);
    let mut process = Process::start();
    for version in [0, 1, 2, 3, 5] {
        let mut request = base.clone();
        request["protocol"] = json!(version);
        refusal(process.send(request), "malformed_request");
    }
    let mut missing = base.clone();
    missing.as_object_mut().unwrap().remove("ancestorRoot");
    refusal(process.send(missing), "malformed_request");
    let sibling = home.with_file_name("sibling");
    fs::create_dir(&sibling).unwrap();
    for (ancestor, code) in [(Value::Null, "malformed_request"), (json!(""), "invalid_root"), (json!("agents"), "invalid_root"), (json!(sibling), "invalid_root")] {
        let mut request = base.clone();
        request["ancestorRoot"] = ancestor;
        refusal(process.send(request), code);
    }
    success(process.send(base));
    process.close();
}

#[test]
fn open_rejects_mismatched_tagged_identity() {
    let (_temp, home) = temp_home();
    let mut process = Process::start();
    let mut request = open_request(&home);
    request["expectedIdentity"][if cfg!(windows) { "fileIndex" } else { "ino" }] = json!("0");
    let error = refusal(process.send(request), "root_identity_mismatch");
    assert!(!error["message"].as_str().unwrap().contains(home.to_str().unwrap()));
    success(process.open(&home));
    process.close();
}

#[test]
fn path_rejection() {
    let (_temp, home) = temp_home();
    let mut process = opened(&home);
    for path in ["", ".", "..", "../outside", "/absolute", "notes\\entry.md", "notes//entry.md", "notes/./entry.md", "notes/../entry.md"] {
        refusal(process.send(read(path, MAX_FILE)), "invalid_request");
    }
    process.close();
}

#[test]
fn replace_cas_and_atomic_delete() {
    let (_temp, home) = temp_home();
    fs::write(home.join("notes/entry.md"), "before").unwrap();
    let mut process = opened(&home);
    let reply = process.raw(b"{\"id\":\"missing\",\"op\":\"read\",\"protocol\":4,\"path\":\"missing.md\",\"maxBytes\":9}\n");
    assert_eq!(reply, format!("{{\"id\":\"missing\",\"ok\":true,\"protocol\":4,\"result\":{{\"exists\":false,\"contentBase64\":\"\",\"revision\":\"{EMPTY}\",\"byteCount\":0}}}}\n").as_bytes());
    let before = success(process.send(read("notes/entry.md", MAX_FILE)));
    let expected = before["revision"].as_str().unwrap();
    let error = refusal(process.send(replace("notes/entry.md", b"replacement", EMPTY, MAX_FILE)), "revision_conflict");
    assert_eq!(error["actualRevision"], expected);
    let after = success(process.send(replace("notes/entry.md", b"replacement", expected, MAX_FILE)));
    assert_eq!(after["contentBase64"], STANDARD_NO_PAD.encode(b"replacement"));
    assert_eq!(fs::read(home.join("notes/entry.md")).unwrap(), b"replacement");
    assert_eq!(success(process.send(delete("notes/entry.md", after["revision"].as_str().unwrap()))), json!({"deleted":true}));
    assert!(!home.join("notes/entry.md").exists());
    process.close();
}

#[test]
fn compare_uses_raw_bytes_beyond_the_read_limit() {
    let (_temp, home) = temp_home();
    let path = "notes/entry.md";
    let mut process = opened(&home);
    for (bytes, code) in [(vec![b'x'; MAX_LOG + 1], "size_limit"), (vec![0xff, 0xfe, 0, b'A'], "invalid_content")] {
        let expected = revision(&bytes);
        for mutation in [replace(path, b"next", &expected, MAX_FILE), delete(path, &expected)] {
            fs::write(home.join(path), &bytes).unwrap();
            refusal(process.send(read(path, MAX_LOG)), code);
            assert_eq!(success(process.send(json!({"id":"observe","protocol":4,"op":"observe","path":path}))), json!({"exists":true,"revision":expected}));
            let mut conflict = mutation.clone();
            conflict["expectedRevision"] = json!(EMPTY);
            assert_eq!(refusal(process.send(conflict), "revision_conflict")["actualRevision"], expected);
            assert_eq!(fs::read(home.join(path)).unwrap(), bytes);
            success(process.send(mutation));
        }
        assert!(!home.join(path).exists());
    }
    process.close();
}

#[test]
fn observe_reports_missing_parent_as_absent() {
    let (_temp, home) = temp_home();
    let mut process = opened(&home);
    let reply = process.raw(b"{\"id\":\"observe\",\"protocol\":4,\"op\":\"observe\",\"path\":\"notes/missing/entry.md\"}\n");
    assert_eq!(reply, format!("{{\"id\":\"observe\",\"ok\":true,\"protocol\":4,\"result\":{{\"exists\":false,\"revision\":\"{EMPTY}\"}}}}\n").as_bytes());
    refusal(process.send(read("notes/missing/entry.md", 1024)), "not_found");
    process.close();
}

#[test]
fn replace_requires_base64_wire() {
    let (_temp, home) = temp_home();
    let mut process = opened(&home);
    let mut request = replace("notes/entry.md", b"a", EMPTY, 1024);
    let mut legacy = request.clone();
    legacy.as_object_mut().unwrap().remove("contentBase64");
    legacy["content"] = json!("private");
    refusal(process.send(legacy), "malformed_request");
    for malformed in ["%%%", "YR", "YQ=="] {
        request["contentBase64"] = json!(malformed);
        refusal(process.send(request.clone()), "invalid_request");
    }
    request["contentBase64"] = json!("Y\r\nQ");
    assert_eq!(success(process.send(request))["contentBase64"], "YQ");
    process.close();
}

#[test]
fn append_and_walk() {
    let (_temp, home) = temp_home();
    fs::write(home.join("notes/one.md"), b"one").unwrap();
    fs::create_dir(home.join("notes/nested")).unwrap();
    fs::write(home.join("notes/nested/two.md"), b"two").unwrap();
    let mut process = opened(&home);
    let append = process.raw(br#"{"id":"append","protocol":4,"op":"append","path":"notes/one.md","content":"+more\ud800","maxBytes":262144}
"#);
    assert_eq!(append, format!("{{\"id\":\"append\",\"ok\":true,\"protocol\":4,\"result\":{{\"exists\":true,\"contentBase64\":\"\",\"revision\":\"{}\",\"byteCount\":11}}}}\n", revision("one+more�".as_bytes())).as_bytes());
    assert_eq!(fs::read_to_string(home.join("notes/one.md")).unwrap(), "one+more�");
    assert_eq!(process.raw(b"{\"id\":\"walk\",\"protocol\":4,\"op\":\"walk\",\"path\":\"notes\",\"maxEntries\":8}\n"), b"{\"id\":\"walk\",\"ok\":true,\"protocol\":4,\"result\":{\"paths\":[\"notes/nested/two.md\",\"notes/one.md\"],\"entries\":[{\"path\":\"notes/nested\",\"kind\":\"directory\"},{\"path\":\"notes/nested/two.md\",\"kind\":\"file\"},{\"path\":\"notes/one.md\",\"kind\":\"file\"}]}}\n");
    process.close();
}

#[test]
fn maximum_read_response_is_bounded() {
    let (_temp, home) = temp_home();
    let content = vec![0; MAX_FILE];
    fs::write(home.join("notes/bounded.md"), &content).unwrap();
    let mut process = opened(&home);
    let state = success(process.send(read("notes/bounded.md", MAX_FILE)));
    assert_eq!(state["byteCount"], MAX_FILE);
    assert_eq!(STANDARD_NO_PAD.decode(state["contentBase64"].as_str().unwrap()).unwrap(), content);
    process.close();
}

#[test]
fn replace_carries_bounded_internal_state_over_stdio() {
    let (_temp, home) = temp_home();
    fs::create_dir(home.join(".byok")).unwrap();
    let mut process = opened(&home);
    let bytes = vec![b'x'; MAX_LOG];
    let result = success(process.send(replace(".byok/agent-memory-outbox.json", &bytes, EMPTY, MAX_LOG)));
    assert_eq!(result["byteCount"], MAX_LOG);
    assert_eq!(result["contentBase64"], STANDARD_NO_PAD.encode(&bytes));
    refusal(process.send(replace(".byok/agent-memory-audit-v1.jsonl", &vec![b'x'; MAX_LOG + 1], EMPTY, MAX_LOG)), "invalid_request");
    refusal(process.send(replace("MEMORY.md", &bytes[..MAX_FILE + 1], EMPTY, MAX_FILE)), "invalid_request");
    process.close();
}

#[test]
fn helper_death_is_observable() {
    let (_temp, home) = temp_home();
    let mut process = opened(&home);
    process.child.kill().unwrap();
    assert!(!process.child.wait().unwrap().success());
}
