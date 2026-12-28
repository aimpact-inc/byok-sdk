use std::{cell::Cell, collections::{BTreeMap, BTreeSet}, ffi::OsStr, fs, path::Path, sync::mpsc, time::{Duration, Instant}};

use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use serde::{Deserialize, Serialize};

use crate::barrier::{RELEASE, Steps};
use crate::platform::{self, Directory};
use crate::session::{MAX_LOCAL_LOG, Session};

use super::{Home, identity, open, revision, temporary::ProbeChild};

const LEDGER: &str = ".byok/agent-memory-intents-v1.json";
const MEMORY: &str = "notes/a.md";
const CHILD: &str = "tests::crash_windows::windows_crash_probe_child";
const POINTS: usize = 21;
const TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Record {
    intent: u32,
    phase: String,
    base: String,
    target: String,
    padding: String,
}

fn memory(intent: u32) -> Vec<u8> { format!("intent {intent:06} memory line\n").repeat(4000).into_bytes() }

impl Record {
    fn new(intent: u32, phase: &str, base: String, target: String) -> Self {
        Self { intent, phase: phase.into(), base, target, padding: format!("{intent:06}").repeat(4000) }
    }

    fn encoded(&self) -> Vec<u8> { serde_json::to_vec(self).unwrap() }

    fn stamp(&self) -> (u32, u8) {
        (self.intent, match self.phase.as_str() { "applying" => 0, "applied" | "uncertain" => 1, "acked" => 2, _ => panic!("unknown phase") })
    }
}

fn replace(active: &Session<'_>, path: &str, previous: &str, bytes: &[u8]) -> String {
    active.replace(path, previous, &STANDARD_NO_PAD.encode(bytes), MAX_LOCAL_LOG as i64).unwrap().revision
}

#[test]
fn windows_crash_probe_child() {
    let Some(path) = std::env::var_os("BYOK_TEST_CRASH_HOME") else { return; };
    let path = Path::new(&path);
    let max: i32 = std::env::var("BYOK_TEST_CRASH_LAST").unwrap().parse().unwrap();
    let stop = std::env::var("BYOK_TEST_CRASH_BLOCK").unwrap();
    let current = Cell::new(None::<u32>);
    let step = Cell::new(0_u32);
    let point = Cell::new(0_usize);
    let event = |stage: &str| {
        if let Some(intent) = current.get() {
            if format!("{intent}:{}", point.get()) == stop {
                println!("CRASHPROBE stop {intent} {} {} {stage}", point.get(), step.get());
                loop { std::thread::park(); }
            }
            point.set(point.get() + 1);
        }
    };
    let sync_dir = |dir: &Directory| { event("before-dir"); let result = dir.sync(); event("after-dir"); result };
    let sync_file = |file: &fs::File| { event("before-file"); let result = platform::sync_file(file); event("after-file"); result };
    let final_cas = || event("final-cas");
    let steps = Steps { sync_directory: &sync_dir, sync_file: &sync_file, before_final_cas: &final_cas, ..RELEASE };
    let active = open(path, path.parent().unwrap(), identity(path), &steps).unwrap();
    let state = active.read(LEDGER, MAX_LOCAL_LOG as i64).unwrap();
    let mut prior = state.revision;
    let mut next = 0;
    if state.exists {
        let mut record: Record = serde_json::from_slice(&STANDARD_NO_PAD.decode(state.content_base64).unwrap()).unwrap();
        next = record.intent + 1;
        println!("CRASHPROBE recovered {} {}", record.intent, record.phase);
        if record.phase == "applying" {
            record.phase = "uncertain".into();
            prior = replace(&active, LEDGER, &prior, &record.encoded());
        } else if record.phase == "applied" {
            prior = replace(&active, LEDGER, &prior, &record.encoded());
            println!("CRASHPROBE applied {} {}", record.intent, record.target);
            record.phase = "acked".into();
            prior = replace(&active, LEDGER, &prior, &record.encoded());
        }
    }
    println!("CRASHPROBE ready {next}");
    for intent in next.. {
        if max >= 0 && intent > max as u32 { break; }
        current.set(Some(intent));
        step.set(0);
        point.set(0);
        let bytes = memory(intent);
        let observed = active.observe(MEMORY).unwrap();
        let remove = observed.exists && intent % 3 == 2;
        let target = revision(if remove { b"" } else { &bytes });
        let mut record = Record::new(intent, "applying", observed.revision, target);
        prior = replace(&active, LEDGER, &prior, &record.encoded());
        step.set(1);
        if remove { active.delete(MEMORY, &record.base).unwrap(); }
        else { assert_eq!(replace(&active, MEMORY, &record.base, &bytes), record.target); }
        step.set(2);
        record.phase = "applied".into();
        prior = replace(&active, LEDGER, &prior, &record.encoded());
        step.set(3);
        println!("CRASHPROBE applied {intent} {}", record.target);
        event("after-send");
        step.set(4);
        record.phase = "acked".into();
        prior = replace(&active, LEDGER, &prior, &record.encoded());
    }
    println!("CRASHPROBE done");
}

struct Observer {
    last: Option<(u32, u8)>,
    applied: BTreeMap<u32, String>,
}

struct Observation {
    record: Option<Record>,
    memory: String,
    exists: bool,
}

impl Observer {
    fn new() -> Self { Self { last: None, applied: BTreeMap::new() } }

    fn observe(&mut self, path: &Path) -> Observation {
        let ledger = fs::read(path.join(LEDGER));
        let memory = fs::read(path.join(MEMORY));
        let exists = memory.is_ok();
        let memory = match memory {
            Ok(bytes) => { assert!(!bytes.is_empty()); revision(&bytes) }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => revision(b""),
            Err(error) => panic!("memory: {error}"),
        };
        let record: Option<Record> = match ledger {
            Ok(bytes) => {
                let record: Record = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(record.encoded(), bytes);
                assert_eq!(record.padding, format!("{:06}", record.intent).repeat(4000));
                assert!(record.target == revision(&self::memory(record.intent)) || (record.intent % 3 == 2 && record.target == revision(b"")));
                if matches!(record.phase.as_str(), "applied" | "acked") { assert_eq!(record.target, memory); }
                else { assert!(matches!(record.phase.as_str(), "applying" | "uncertain") && (record.base == memory || record.target == memory)); }
                if let Some((latest, target)) = self.applied.last_key_value() {
                    assert!(record.intent > *latest || (record.intent == *latest && matches!(record.phase.as_str(), "applied" | "acked")));
                    if record.intent == *latest { assert_eq!(target, &record.target); }
                }
                assert!(self.last.is_none_or(|last| record.stamp() >= last));
                self.last = Some(record.stamp());
                Some(record)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => { assert!(!exists && self.applied.is_empty() && self.last.is_none()); None }
            Err(error) => panic!("ledger: {error}"),
        };
        Observation { record, memory, exists }
    }

    fn run(&mut self, home: &Home, last: i32, stop: &str, delay: Option<Duration>) -> Vec<(String, Duration)> {
        let start = Instant::now();
        let last = last.to_string();
        let mut probe = ProbeChild::start(CHILD, &[("BYOK_TEST_CRASH_HOME", home.path.as_os_str()),
            ("BYOK_TEST_CRASH_LAST", OsStr::new(&last)), ("BYOK_TEST_CRASH_BLOCK", OsStr::new(stop))]);
        let mut events = Vec::new();
        let mut killed = false;
        loop {
            let elapsed = start.elapsed();
            let wait = if let Some(delay) = delay.filter(|_| !killed) {
                if elapsed >= delay {
                    probe.child.kill().unwrap();
                    killed = true;
                    TIMEOUT
                } else { delay - elapsed }
            } else { TIMEOUT };
            match probe.lines.recv_timeout(wait) {
                Ok(line) => {
                    let Some((_, event)) = line.split_once("CRASHPROBE ") else { continue; };
                    if let Some(applied) = event.strip_prefix("applied ") {
                        let (intent, target) = applied.split_once(' ').unwrap();
                        self.applied.insert(intent.parse().unwrap(), target.to_owned());
                    }
                    if event.starts_with("stop ") && !killed {
                        probe.child.kill().unwrap();
                        killed = true;
                    }
                    events.push((event.to_owned(), elapsed));
                }
                Err(mpsc::RecvTimeoutError::Timeout) if delay.is_some() && !killed => {
                    probe.child.kill().unwrap();
                    killed = true;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(error) => panic!("crash child did not exit: {error}"),
            }
        }
        assert_eq!(probe.child.wait().unwrap().success(), !killed);
        assert_eq!(killed, !stop.is_empty() || delay.is_some(), "{events:?}");
        events
    }
}

#[test]
fn windows_process_kill_at_each_barrier_point_on_ntfs() {
    for intent in 0..3_u32 {
        for point in 0..POINTS {
            let home = Home::new();
            assert_eq!(home.pin().filesystem().unwrap(), "NTFS");
            let mut observer = Observer::new();
            let events = observer.run(&home, intent as i32, &format!("{intent}:{point}"), None);
            let event = &events.last().unwrap().0;
            let parts = event.split_whitespace().collect::<Vec<_>>();
            assert!(matches!(parts.as_slice(), ["stop", _, _, _, _]), "{events:?}");
            assert_eq!(parts[1].parse::<u32>().unwrap(), intent);
            assert_eq!(parts[2].parse::<usize>().unwrap(), point);
            let step: usize = parts[3].parse().unwrap();
            let position = step * 2 + usize::from(parts[4].ends_with("-dir") || step == 3);
            let killed = observer.observe(&home.path);
            match position {
                0 if intent == 0 => assert!(killed.record.is_none()),
                0 => {
                    let record = killed.record.as_ref().unwrap();
                    assert_eq!(record.intent, intent - 1);
                    assert_eq!(record.phase, "acked");
                }
                _ => {
                    let record = killed.record.as_ref().unwrap();
                    assert_eq!(record.intent, intent);
                    assert_eq!(record.phase, if position <= 4 { "applying" } else if position <= 8 { "applied" } else { "acked" });
                    assert_eq!(killed.memory == record.target, position >= 3);
                    assert_eq!(observer.applied.contains_key(&intent), position >= 7);
                }
            }
            if let Some(record) = killed.record.as_ref() {
                observer.run(&home, record.intent as i32, "", None);
                let recovered = observer.observe(&home.path);
                let settled = recovered.record.unwrap();
                assert_eq!(settled.intent, record.intent);
                assert_eq!(settled.phase, if record.phase == "applying" { "uncertain" } else { "acked" });
                assert_eq!(recovered.memory, killed.memory);
                assert_eq!(recovered.exists, killed.exists);
            }
            observer.run(&home, intent as i32 + 1, "", None);
            let final_record = observer.observe(&home.path).record.unwrap();
            assert_eq!(final_record.intent, intent + 1);
            assert_eq!(final_record.phase, "acked");
            println!("NTFS process kill intent={intent} point={point} step={step} stage={} recovered", parts[4]);
        }
    }
}

#[test]
fn windows_process_kill_at_random_times_on_ntfs() {
    let home = Home::new();
    assert_eq!(home.pin().filesystem().unwrap(), "NTFS");
    let mut observer = Observer::new();
    let calibration = observer.run(&home, 4, "", None);
    assert_eq!(calibration.first().unwrap().0, "ready 0");
    assert_eq!(calibration.last().unwrap().0, "done");
    let startup = calibration.first().unwrap().1;
    let per_intent = (calibration.last().unwrap().1 - startup) / 5;
    observer.observe(&home.path);
    let bound = u64::try_from((startup + per_intent * 3).as_micros()).unwrap().max(1);
    let mut seed = [0; 8];
    getrandom::fill(&mut seed).unwrap();
    let seed = u64::from_le_bytes(seed);
    let mut random = seed;
    let mut phases = BTreeSet::new();
    let mut before_ready = 0;
    for _ in 0..150 {
        random = random.wrapping_mul(6364136223846793005).wrapping_add(1);
        let delay = Duration::from_micros(1000 + random % bound);
        let events = observer.run(&home, -1, "", Some(delay));
        if !events.iter().any(|(event, _)| event.starts_with("ready ")) { before_ready += 1; }
        phases.insert(observer.observe(&home.path).record.unwrap().phase);
    }
    assert!(observer.last.unwrap().0 > 4);
    assert!(before_ready < 75 && ["applying", "applied", "acked"].iter().all(|phase| phases.contains(*phase)), "seed={seed} before_ready={before_ready} phases={phases:?}");
    println!("NTFS 150 timed process kills seed={seed} before_ready={before_ready} phases={phases:?}");
}
