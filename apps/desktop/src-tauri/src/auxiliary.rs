use dedupe_backend::{CancelCheck, CommandError};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc, Mutex,
};

#[derive(Default)]
pub(super) struct AuxiliaryOperations(Arc<Mutex<Option<Reservation>>>);

struct Reservation {
    id: String,
    cancellation: Arc<AuxiliaryCancellation>,
    claimed: bool,
}

pub(super) struct AuxiliaryWorker {
    pub cancellation: Arc<AuxiliaryCancellation>,
    operations: Arc<Mutex<Option<Reservation>>>,
}

impl Drop for AuxiliaryWorker {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.operations.lock() {
            if slot.as_ref().is_some_and(|reservation| {
                Arc::ptr_eq(&reservation.cancellation, &self.cancellation)
            }) {
                *slot = None;
            }
        }
    }
}

#[derive(Default)]
pub(super) struct AuxiliaryCancellation(AtomicU8);

impl AuxiliaryCancellation {
    const ACTIVE: u8 = 0;
    const CANCELED: u8 = 1;
    const PUBLISHING: u8 = 2;

    fn request(&self) -> bool {
        self.0
            .compare_exchange(
                Self::ACTIVE,
                Self::CANCELED,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }
}

impl CancelCheck for AuxiliaryCancellation {
    fn is_canceled(&self) -> bool {
        self.0.load(Ordering::Acquire) == Self::CANCELED
    }

    fn begin_commit(&self) -> bool {
        self.0.compare_exchange(
            Self::ACTIVE,
            Self::PUBLISHING,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) != Err(Self::CANCELED)
    }
}

fn state_error() -> CommandError {
    CommandError {
        category: "internal_error".into(),
        message: "The desktop operation state is unavailable.".into(),
        detail: None,
    }
}

impl AuxiliaryOperations {
    pub fn prepare(&self, id: String) -> Result<(), CommandError> {
        let mut slot = self.0.lock().map_err(|_| state_error())?;
        if slot.as_ref().is_some_and(|operation| operation.claimed) {
            return Err(CommandError {
                category: "busy".into(),
                message: "Another desktop operation is already running.".into(),
                detail: None,
            });
        }

        // A fresh request can recover an unclaimed reservation after a webview reload.
        *slot = Some(Reservation {
            id,
            cancellation: Arc::new(AuxiliaryCancellation::default()),
            claimed: false,
        });
        Ok(())
    }

    pub fn cancel(&self, id: &str) -> Result<bool, CommandError> {
        let slot = self.0.lock().map_err(|_| state_error())?;
        Ok(slot
            .as_ref()
            .is_some_and(|operation| operation.id == id && operation.cancellation.request()))
    }

    pub fn claim(&self, id: Option<String>) -> Result<AuxiliaryWorker, CommandError> {
        let cancellation = if let Some(id) = id {
            let mut slot = self.0.lock().map_err(|_| state_error())?;
            let reservation = slot
                .as_mut()
                .filter(|reservation| reservation.id == id && !reservation.claimed)
                .ok_or_else(|| CommandError {
                    category: "invalid_config".into(),
                    message: "The desktop operation reservation is no longer active.".into(),
                    detail: None,
                })?;
            reservation.claimed = true;
            Arc::clone(&reservation.cancellation)
        } else {
            Arc::new(AuxiliaryCancellation::default())
        };
        Ok(AuxiliaryWorker {
            cancellation,
            operations: Arc::clone(&self.0),
        })
    }
}
