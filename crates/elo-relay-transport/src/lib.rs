//! Mobile v1 (NK + StreamMux) and independent, one-pair-per-stream uplink v2.
pub mod ik;
pub mod mux;
pub mod noise;
pub mod uds_preamble;

pub fn valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}
