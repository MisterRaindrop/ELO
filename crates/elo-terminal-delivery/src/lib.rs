//! Authority screen, renderer credit scheduling, and terminal view delivery.

pub mod delivery;
pub mod module;
pub mod scheduler;
pub mod screen;

pub use delivery::{
    AuthorityVersion, DeliveryEvent, ReconnectAction, ReconnectCoordinator, TerminalDelivery,
    TerminalPty, ViewerHandle,
};
pub use module::TerminalDeliveryModule;
pub use scheduler::{Ack, OutputScheduler};
pub use screen::{AuthorityScreen, ScreenSize, ScreenSnapshot};

pub const CRATE_NAME: &str = "elo-terminal-delivery";
