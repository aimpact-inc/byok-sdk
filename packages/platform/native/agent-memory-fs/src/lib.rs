mod barrier;
mod platform;
mod protocol;
mod restore;
mod session;
mod temporary;
mod tree;

#[cfg(test)]
#[path = "../tests/unit/mod.rs"]
mod tests;

use std::io::{self, BufRead, Write};

/// Return the stable stderr code for a failed invocation.
pub fn run(arguments: &[std::ffi::OsString], input: impl BufRead, mut output: impl Write) -> Result<(), &'static str> {
    const FAILED: &str = "agent-memory-fs failed";
    let [command] = arguments else { return Err(FAILED); };
    match command.to_str() {
        Some("--version") => writeln!(output, "{}", protocol::HELPER_VERSION).and_then(|()| output.flush()).map_err(|_| FAILED),
        Some("root-barrier") => barrier::root_barrier(input, &barrier::RELEASE),
        Some("serve") => protocol::serve(input, output, &barrier::RELEASE).map_err(|_: io::Error| FAILED),
        _ => Err(FAILED),
    }
}
