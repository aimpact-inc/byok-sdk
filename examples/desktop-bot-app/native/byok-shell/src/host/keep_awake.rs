//! Epoch-ordered OS sleep-inhibition controller tied to active Host work.

use std::sync::{Arc, Mutex, MutexGuard};

use crate::power::{KeepAwakeBackend, KeepAwakeGuard, PowerError};

use super::config::PowerErrorCallback;

struct PowerControllerState {
    /// The owner's choice; off holds no guard whatever the Host does.
    enabled: bool,
    /// The run whose work would keep the computer awake, so that turning the choice on takes effect at once.
    working_run: Option<u64>,
    closed_through: u64,
    busy: bool,
    transition_seq: u64,
    guard: Option<Box<dyn KeepAwakeGuard>>,
    last_error: Option<PowerError>,
}

pub(super) struct KeepAwakeController {
    backend: Arc<dyn KeepAwakeBackend>,
    on_error: PowerErrorCallback,
    who: String,
    reason: String,
    state: Mutex<PowerControllerState>,
}

impl KeepAwakeController {
    pub(super) fn new(
        backend: Arc<dyn KeepAwakeBackend>,
        on_error: PowerErrorCallback,
        who: String,
        reason: String,
    ) -> Self {
        Self {
            backend,
            on_error,
            who,
            reason,
            state: Mutex::new(PowerControllerState {
                enabled: true,
                working_run: None,
                closed_through: 0,
                busy: false,
                transition_seq: 0,
                guard: None,
                last_error: None,
            }),
        }
    }

    pub(super) fn sync_for_run(&self, run_id: u64, has_work: bool) {
        let mut st = self.state.lock().expect("power controller lock poisoned");
        if run_id <= st.closed_through {
            return;
        }
        st.working_run = has_work.then_some(run_id);
        self.apply(st, run_id);
    }

    /// Takes the owner's choice. Acquires or releases at once when the Host has work now.
    pub(super) fn set_enabled(&self, enabled: bool) {
        let mut st = self.state.lock().expect("power controller lock poisoned");
        st.enabled = enabled;
        if let Some(run_id) = st.working_run {
            self.apply(st, run_id);
        }
    }

    /// Brings the guard in line with the choice and the work, acquiring and releasing off the lock.
    fn apply(&self, mut st: MutexGuard<'_, PowerControllerState>, run_id: u64) {
        let seq = if st.enabled && st.working_run.is_some() {
            if st.busy {
                return;
            }
            st.busy = true;
            st.transition_seq = st.transition_seq.saturating_add(1);
            st.transition_seq
        } else {
            if !st.busy && st.guard.is_none() {
                return;
            }
            st.busy = false;
            st.transition_seq = st.transition_seq.saturating_add(1);
            let old = st.guard.take();
            drop(st);
            drop(old);
            return;
        };
        drop(st);

        let result = self.backend.acquire(&self.who, &self.reason);
        let mut drop_stale: Option<Box<dyn KeepAwakeGuard>> = None;
        let mut notify_err: Option<PowerError> = None;
        {
            let mut st = self.state.lock().expect("power controller lock poisoned");
            let still_current = run_id > st.closed_through && st.busy && st.transition_seq == seq;
            match result {
                Ok(guard) => {
                    if still_current {
                        drop_stale = st.guard.replace(guard);
                        st.last_error = None;
                    } else {
                        drop_stale = Some(guard);
                    }
                }
                Err(err) => {
                    if still_current {
                        st.last_error = Some(err.clone());
                        notify_err = Some(err);
                    }
                }
            }
        }
        drop(drop_stale);
        if let Some(err) = notify_err {
            (self.on_error)(err);
        }
    }

    pub(super) fn release_through(&self, epoch: u64) {
        let old = {
            let mut st = self.state.lock().expect("power controller lock poisoned");
            st.closed_through = st.closed_through.max(epoch);
            st.working_run = None;
            st.busy = false;
            st.transition_seq = st.transition_seq.saturating_add(1);
            st.guard.take()
        };
        drop(old);
    }

    pub(super) fn last_error(&self) -> Option<PowerError> {
        self.state
            .lock()
            .expect("power controller lock poisoned")
            .last_error
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    struct Held(Arc<AtomicUsize>);

    impl Drop for Held {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    impl KeepAwakeGuard for Held {}

    struct Counting(Arc<AtomicUsize>);

    impl KeepAwakeBackend for Counting {
        fn acquire(
            &self,
            _who: &str,
            _reason: &str,
        ) -> Result<Box<dyn KeepAwakeGuard>, PowerError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(Held(Arc::clone(&self.0))))
        }
    }

    #[test]
    fn the_choice_holds_and_releases_at_once_and_only_while_there_is_work() {
        let held = Arc::new(AtomicUsize::new(0));
        let count = || held.load(Ordering::SeqCst);
        let controller = KeepAwakeController::new(
            Arc::new(Counting(Arc::clone(&held))),
            Arc::new(|_| {}),
            "who".to_owned(),
            "why".to_owned(),
        );

        controller.set_enabled(false);
        controller.sync_for_run(1, true);
        assert_eq!(count(), 0, "off: work holds nothing");
        controller.set_enabled(true);
        assert_eq!(count(), 1, "turned on while working");
        controller.set_enabled(false);
        assert_eq!(count(), 0, "turned off while working");

        controller.sync_for_run(1, false);
        controller.set_enabled(true);
        assert_eq!(count(), 0, "on, but idle");
        controller.sync_for_run(1, true);
        assert_eq!(count(), 1);

        controller.release_through(1);
        controller.set_enabled(false);
        controller.set_enabled(true);
        assert_eq!(count(), 0, "a run that ended holds nothing again");
    }
}
