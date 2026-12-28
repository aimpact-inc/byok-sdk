use std::io::{self, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    // Panics must not put a pathname, request or backtrace on the wire.
    std::panic::set_hook(Box::new(|_| {
        let _ = writeln!(io::stderr().lock(), "agent-memory-fs failed");
    }));
    let arguments: Vec<_> = std::env::args_os().skip(1).collect();
    match byok_agent_memory_fs::run(&arguments, io::stdin().lock(), io::stdout().lock()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(code) => {
            let _ = writeln!(io::stderr().lock(), "{code}");
            ExitCode::FAILURE
        }
    }
}
