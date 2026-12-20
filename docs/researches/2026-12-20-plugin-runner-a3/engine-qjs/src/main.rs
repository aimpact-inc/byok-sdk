//! A3 research prototype, Route B (#3413): an engine process that runs one plugin script in QuickJS-ng.
//!
//! rquickjs 0.15.0 bundles QuickJS-ng 0.18.0, the engine version NSH 0.10.1 embeds. The script gets
//! ECMAScript and the injected `context` only: no module loader, no quickjs-libc std/os modules, and no
//! file, network, process or environment API. Memory is capped by the engine allocator before any plugin
//! code runs; call deadlines and cancellation stop the interpreter through its interrupt handler.
use rquickjs::{CatchResultExt, Context, Ctx, Function, Module, Object, Persistent, Runtime};
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use std::io::{BufRead, Write};
use std::path::{Component, Path};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const CORE: &str = include_str!("../../runner/core.js");
const GLUE: &str = include_str!("../../runner/qjs-main.js");
const DEFAULT_MEMORY_BYTES: usize = 256 * 1024 * 1024;
const STACK_BYTES: usize = 1024 * 1024;
const MAX_ENTRY_BYTES: u64 = 4 * 1024 * 1024;
const CANCEL_GRACE_MS: u64 = 2_000;
const EXIT_OUT_OF_MEMORY: i32 = 70;
const EXIT_DEADLINE: i32 = 71;

struct Watch {
    deadline_ms: AtomicU64,
    cancel_at_ms: AtomicU64,
    interrupted: AtomicBool,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn write_line(line: &str) {
    let mut out = std::io::stdout().lock();
    // A closed stdout means the Host is gone; the process exits on the next read.
    let _ = out.write_all(line.as_bytes()).and_then(|()| out.write_all(b"\n")).and_then(|()| out.flush());
}

/// The handshake's `"memoryBytes":N`, read before the line reaches JavaScript so the cap holds for the
/// plugin's top-level code too.
fn handshake_memory(line: &str) -> Option<usize> {
    if !line.contains("\"byok/handshake\"") {
        return None;
    }
    let start = line.find("\"memoryBytes\":")? + "\"memoryBytes\":".len();
    let digits: String = line[start..].chars().skip_while(|c| *c == ' ').take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

fn read_snapshot(root: &str, entry: &str) -> Result<(String, String), String> {
    let relative = Path::new(entry);
    if !relative.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
        || relative.extension().and_then(|e| e.to_str()) != Some("mjs")
    {
        return Err("entry must be a relative .mjs path inside the snapshot".into());
    }
    let file = Path::new(root).join(relative);
    let size = std::fs::metadata(&file).map_err(|e| e.to_string())?.len();
    if size > MAX_ENTRY_BYTES {
        return Err("entry is larger than the engine limit".into());
    }
    let bytes = std::fs::read(&file).map_err(|e| e.to_string())?;
    let digest = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    Ok((String::from_utf8(bytes).map_err(|e| e.to_string())?, digest))
}

#[cfg(unix)]
fn max_rss_kb() -> i64 {
    // SAFETY: getrusage writes into the zeroed struct we own.
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } != 0 {
        return -1;
    }
    // macOS reports ru_maxrss in bytes, Linux in kilobytes.
    if cfg!(target_os = "macos") {
        usage.ru_maxrss / 1024
    } else {
        usage.ru_maxrss
    }
}

/// Windows has no getrusage; the Host reads peak memory from the Job Object instead.
#[cfg(not(unix))]
fn max_rss_kb() -> i64 {
    -1
}

fn finish(runtime: &Runtime, memory_limit: usize, code: i32) -> ! {
    let usage = runtime.memory_usage();
    write_line(&format!(
        "{{\"jsonrpc\":\"2.0\",\"method\":\"byok/exitStats\",\"params\":{{\"maxRssKb\":{},\"jsMallocBytes\":{},\"jsMemoryLimit\":{}}}}}",
        max_rss_kb(),
        usage.malloc_size,
        memory_limit
    ));
    std::process::exit(code);
}

fn install_engine<'js>(
    ctx: &Ctx<'js>,
    watch: &Arc<Watch>,
    active_call: &Rc<RefCell<Option<String>>>,
    exit_code: &Rc<Cell<Option<i32>>>,
    memory_limit: &Rc<Cell<usize>>,
) -> rquickjs::Result<Object<'js>> {
    let engine = Object::new(ctx.clone())?;
    let info = Object::new(ctx.clone())?;
    info.set("name", "quickjs-ng")?;
    info.set("version", "0.18.0")?;
    info.set("binding", "rquickjs 0.15.0")?;
    engine.set("info", info)?;
    engine.set("send", Function::new(ctx.clone(), |line: String| write_line(&line))?)?;
    engine.set(
        "readSnapshot",
        Function::new(ctx.clone(), |ctx: Ctx<'js>, root: String, entry: String| -> rquickjs::Result<Object<'js>> {
            let (text, sha256) = read_snapshot(&root, &entry).map_err(|e| rquickjs::Exception::throw_message(&ctx, &e))?;
            let result = Object::new(ctx.clone())?;
            result.set("text", text)?;
            result.set("sha256", sha256)?;
            Ok(result)
        })?,
    )?;
    engine.set(
        "loadPlugin",
        Function::new(ctx.clone(), |ctx: Ctx<'js>, source: String| -> rquickjs::Result<Object<'js>> {
            // No loader is installed, so any import in the plugin fails to resolve.
            let (module, evaluated) = Module::declare(ctx.clone(), "plugin:entry", source)?.eval()?;
            let result = Object::new(ctx.clone())?;
            result.set("evaluated", evaluated)?;
            result.set("namespace", module.namespace()?)?;
            Ok(result)
        })?,
    )?;
    let (call_watch, call_slot) = (watch.clone(), active_call.clone());
    engine.set(
        "callState",
        Function::new(ctx.clone(), move |id: Option<String>, timeout_ms: f64| {
            call_watch.cancel_at_ms.store(0, Ordering::SeqCst);
            let deadline = if id.is_some() && timeout_ms > 0.0 { now_ms() + timeout_ms as u64 } else { 0 };
            call_watch.deadline_ms.store(deadline, Ordering::SeqCst);
            *call_slot.borrow_mut() = id;
        })?,
    )?;
    let exit_slot = exit_code.clone();
    engine.set("exit", Function::new(ctx.clone(), move |code: i32| exit_slot.set(Some(code)))?)?;
    let limit = memory_limit.clone();
    engine.set("memoryLimit", Function::new(ctx.clone(), move || limit.get() as f64)?)?;
    Ok(engine)
}

fn main() {
    // D3: the command line carries no script path, user argument or credential.
    if std::env::args_os().len() > 1 {
        eprintln!("byok-js-engine takes no arguments");
        std::process::exit(64);
    }
    let watch = Arc::new(Watch { deadline_ms: AtomicU64::new(0), cancel_at_ms: AtomicU64::new(0), interrupted: AtomicBool::new(false) });
    let (lines_tx, lines) = mpsc::channel::<String>();
    {
        let watch = watch.clone();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                // Seen here, not in JavaScript, so a busy script still meets its cancellation grace.
                if line.contains("\"notifications/cancelled\"") {
                    watch.cancel_at_ms.store(now_ms(), Ordering::SeqCst);
                }
                if lines_tx.send(line).is_err() {
                    break;
                }
            }
        });
    }

    let runtime = Runtime::new().expect("QuickJS runtime");
    runtime.set_max_stack_size(STACK_BYTES);
    runtime.set_memory_limit(DEFAULT_MEMORY_BYTES);
    {
        let watch = watch.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            let now = now_ms();
            let deadline = watch.deadline_ms.load(Ordering::SeqCst);
            let cancel_at = watch.cancel_at_ms.load(Ordering::SeqCst);
            let stop = (deadline != 0 && now > deadline) || (cancel_at != 0 && now > cancel_at + CANCEL_GRACE_MS);
            if stop {
                watch.interrupted.store(true, Ordering::SeqCst);
            }
            stop
        })));
    }
    let context = Context::full(&runtime).expect("QuickJS context");
    let active_call: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
    let exit_code: Rc<Cell<Option<i32>>> = Rc::new(Cell::new(None));
    let memory_limit = Rc::new(Cell::new(DEFAULT_MEMORY_BYTES));

    let entry_points = context.with(|ctx| {
        let engine = install_engine(&ctx, &watch, &active_call, &exit_code, &memory_limit).expect("engine functions");
        ctx.globals().set("__byok_engine", engine).expect("engine global");
        let source = format!("(function () {{\n{CORE}\n{GLUE}\n}})()");
        let entry: Object = ctx.eval(source).catch(&ctx).expect("runner core");
        Persistent::save(&ctx, entry)
    });

    let mut limit_set = false;
    loop {
        let deadline = watch.deadline_ms.load(Ordering::SeqCst);
        let received = if deadline == 0 {
            lines.recv().map_err(|_| true)
        } else {
            // A call awaiting the Host runs no JavaScript, so the interrupt handler cannot see its deadline.
            lines.recv_timeout(Duration::from_millis(deadline.saturating_sub(now_ms()))).map_err(|e| matches!(e, mpsc::RecvTimeoutError::Disconnected))
        };
        let line = match received {
            Ok(line) => Some(line),
            Err(true) => None,
            Err(false) => {
                watch.interrupted.store(true, Ordering::SeqCst);
                None
            }
        };
        if let Some(line) = &line {
            if !limit_set {
                if let Some(bytes) = handshake_memory(line) {
                    runtime.set_memory_limit(bytes);
                    memory_limit.set(bytes);
                    limit_set = true;
                }
            }
        }
        let mut out_of_memory = false;
        if !watch.interrupted.load(Ordering::SeqCst) {
            context.with(|ctx| {
                let entry = entry_points.clone().restore(&ctx).expect("entry points");
                let handler: Function = entry.get(if line.is_some() { "onLine" } else { "onClose" }).expect("entry function");
                let call = match &line {
                    Some(line) => handler.call::<_, ()>((line.as_str(),)),
                    None => handler.call::<_, ()>(()),
                };
                // QuickJS-ng's out-of-memory error is uncatchable: it unwinds past the core's own catch, so
                // only this loop sees it, and the engine answers for the core.
                if let Err(error) = call.catch(&ctx) {
                    let text = error.to_string();
                    out_of_memory |= text.contains("out of memory");
                    if !watch.interrupted.load(Ordering::SeqCst) {
                        eprintln!("runner core failed: {text}");
                    }
                }
                while !out_of_memory {
                    let Err(error) = ctx.drain_jobs() else { break };
                    if watch.interrupted.load(Ordering::SeqCst) {
                        break;
                    }
                    let text = error.into_value(&ctx).catch(&ctx).map_or_else(|e| e.to_string(), |v| format!("{v:?}"));
                    out_of_memory |= text.contains("out of memory");
                    eprintln!("plugin job failed: {text}");
                }
            });
        }
        if out_of_memory {
            // D8: an instance that ran out of memory is closed, never reused.
            if let Some(id) = active_call.borrow().as_ref() {
                write_line(&format!(
                    "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"isError\":true,\"content\":[{{\"type\":\"text\",\"text\":\"out of memory\"}}],\"_meta\":{{\"byok\":{{\"code\":\"resource_exhausted\"}}}}}}}}"
                ));
            }
            finish(&runtime, memory_limit.get(), EXIT_OUT_OF_MEMORY);
        }
        if watch.interrupted.load(Ordering::SeqCst) {
            if let Some(id) = active_call.borrow().as_ref() {
                write_line(&format!("{{\"jsonrpc\":\"2.0\",\"id\":{id},\"error\":{{\"code\":-32001,\"message\":\"deadline_exceeded\"}}}}"));
            }
            finish(&runtime, memory_limit.get(), EXIT_DEADLINE);
        }
        if let Some(code) = exit_code.get() {
            finish(&runtime, memory_limit.get(), code);
        }
        if line.is_none() {
            finish(&runtime, memory_limit.get(), 0);
        }
    }
}
