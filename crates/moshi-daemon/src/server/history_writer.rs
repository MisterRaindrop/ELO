//! One outstanding job per terminal, independent of the amount of its output.
//! Requeue at the tail after a flush so a noisy PTY cannot monopolize a writer.
use super::{
    Server,
    runtime::{Runtime, Terminal},
};
use std::sync::{Arc, Mutex, Weak, mpsc};

type Job = (Weak<Server>, Weak<Terminal>);
pub(super) struct Writer(mpsc::Sender<Job>);

impl Writer {
    pub fn new() -> Self {
        // The queue contains only weak handles and is bounded by the number of
        // sessions. Each session owns its bounded journal until the writer takes it.
        let (tx, rx) = mpsc::channel::<Job>();
        let rx = Arc::new(Mutex::new(rx));
        for _ in 0..2 {
            let receiver = Arc::clone(&rx);
            if let Err(error) = std::thread::Builder::new()
                .name("daemon-history".into())
                .spawn(move || {
                    loop {
                        let job = receiver.lock().unwrap().recv();
                        let Ok((server, terminal)) = job else { break };
                        let (Some(server), Some(terminal)) = (server.upgrade(), terminal.upgrade())
                        else {
                            continue;
                        };
                        server.flush_terminal(&terminal);
                        let mut session = terminal.lock();
                        session.history_queued = false;
                        if std::mem::take(&mut session.history_again) || session.history_due() {
                            server.schedule_history(&terminal, &mut session);
                        }
                        terminal.history_progress.notify_all();
                    }
                })
            {
                eprintln!("could not start history worker: {error}");
            }
        }
        Self(tx)
    }
}

impl Server {
    pub(super) fn schedule_history(
        self: &Arc<Self>,
        terminal: &Arc<Terminal>,
        session: &mut Runtime,
    ) {
        if session.closed || !session.history_dirty() {
            return;
        }
        if session.history_queued {
            session.history_again = true;
            return;
        }
        session.history_queued = self
            .history_writer
            .0
            .send((Arc::downgrade(self), Arc::downgrade(terminal)))
            .is_ok();
        if !session.history_queued {
            // Preserve a bounded fallback if no writer could start. Shutdown still flushes.
            session.retry_checkpoint();
        }
    }
}
