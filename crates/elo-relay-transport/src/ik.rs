//! RFC 0001 §3.1. Each WebSocket binary message carries exactly one Noise
//! message. There is no multiplexing or unencrypted transport type byte.
use snow::{
    Builder, HandshakeState, TransportState,
    params::DHChoice,
    resolvers::{CryptoResolver, DefaultResolver},
};

use crate::valid_identifier;

pub const PROTOCOL: &str = "Noise_IK_25519_ChaChaPoly_SHA256";
pub const FLAG_MUX_SSH: u8 = 0x00;
pub const FLAG_MUX_CORE: u8 = 0x02;
pub const MAX_PAYLOAD: usize = 65_500;
pub const MAX_WIRE: usize = 1 + MAX_PAYLOAD + 16;
const MSG1: usize = 2 + 32 + 48 + 4 + 16;
const MSG2: usize = 2 + 32 + 4 + 16;
pub type Key = [u8; 32];

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("invalid IK message or identity")]
    Invalid,
    #[error("client is not authorized")]
    Unauthorized,
    #[error("requested target flag is not supported by remote host")]
    TargetUnsupported,
    #[error("IK authentication failed")]
    Crypto(#[from] snow::Error),
}
type Result<T> = std::result::Result<T, Error>;

fn builder() -> Builder<'static> {
    Builder::new(PROTOCOL.parse().expect("IK protocol"))
}

pub fn generate_keypair() -> Result<(Key, Key)> {
    let pair = builder().generate_keypair()?;
    Ok((
        pair.private.try_into().unwrap(),
        pair.public.try_into().unwrap(),
    ))
}

fn dh(private: &Key) -> Box<dyn snow::types::Dh> {
    let mut dh = DefaultResolver.resolve_dh(&DHChoice::Curve25519).unwrap();
    dh.set(private);
    dh
}

pub fn public_key(private: &Key) -> Key {
    dh(private).pubkey().try_into().unwrap()
}

// snow 0.9's default resolver accepts non-contributory X25519 points.
fn check_peer(private: &Key, peer: &Key) -> Result<()> {
    let mut shared = [0; 32];
    dh(private).dh(peer, &mut shared)?;
    if shared == [0; 32] {
        return Err(Error::Invalid);
    }
    Ok(())
}

fn prologue(space: &str, host: &str) -> Result<String> {
    if !valid_identifier(space) || !valid_identifier(host) {
        return Err(Error::Invalid);
    }
    Ok(format!("elo-uplink-e2ee/2\0{space}\0{host}"))
}

fn write<const N: usize>(state: &mut HandshakeState, kind: u8, flags: u8) -> Result<[u8; N]> {
    let mut msg = [0; N];
    msg[..2].copy_from_slice(&[2, kind]);
    if state.write_message(&[flags, 0, 0, 0], &mut msg[2..])? != N - 2 {
        return Err(Error::Invalid);
    }
    Ok(msg)
}

fn read(state: &mut HandshakeState, kind: u8, msg: &[u8], len: usize) -> Result<u8> {
    if msg.len() != len || msg[..2] != [2, kind] {
        return Err(Error::Invalid);
    }
    let mut payload = [0; 4];
    if state.read_message(&msg[2..], &mut payload)? != 4 || payload[1..] != [0; 3] {
        return Err(Error::Invalid);
    }
    Ok(payload[0])
}

pub struct IkInitiator {
    state: HandshakeState,
    offered: u8,
}

impl IkInitiator {
    pub fn start(
        private: &Key,
        host_pub: &Key,
        space: &str,
        host: &str,
        offered: u8,
    ) -> Result<(Self, [u8; MSG1])> {
        check_peer(private, host_pub)?;
        let mut state = builder()
            .prologue(prologue(space, host)?.as_bytes())?
            .local_private_key(private)?
            .remote_public_key(host_pub)?
            .build_initiator()?;
        let first = write(&mut state, 1, offered)?;
        Ok((Self { state, offered }, first))
    }

    pub fn finish(mut self, msg: &[u8]) -> Result<Session> {
        let selected = read(&mut self.state, 2, msg, MSG2)?;
        if selected & !self.offered != 0 {
            return Err(Error::Invalid);
        }
        Session::new(self.state, selected)
    }

    /// Strict target-selection handshake completion (RFC 0003 §3.1): requires
    /// `selected == offered` before entering transport mode so `FLAG_MUX_CORE (0x02)`
    /// can never silently downgrade to SSH (`0x00`).
    pub fn finish_strict(self, msg: &[u8]) -> Result<Session> {
        let offered = self.offered;
        let session = self.finish(msg)?;
        if session.selected_flags != offered {
            return Err(Error::TargetUnsupported);
        }
        Ok(session)
    }
}

pub struct IkResponder;

impl IkResponder {
    /// Authorization happens after authenticating message 1 and before
    /// producing *any* reply. The caller must still require a fresh Ready.
    pub fn respond(
        private: &Key,
        space: &str,
        host: &str,
        msg: &[u8],
        supported: u8,
        authorize: impl FnOnce(&Key) -> bool,
    ) -> Result<([u8; MSG2], Session)> {
        let mut state = builder()
            .prologue(prologue(space, host)?.as_bytes())?
            .local_private_key(private)?
            .build_responder()?;
        let offered = read(&mut state, 1, msg, MSG1)?;
        let client_pub = remote_key(&state)?;
        if !authorize(&client_pub) {
            return Err(Error::Unauthorized);
        }
        check_peer(private, &client_pub)?;
        let selected = offered & supported;
        let reply = write(&mut state, 2, selected)?;
        Ok((reply, Session::new(state, selected)?))
    }
}

fn remote_key(state: &HandshakeState) -> Result<Key> {
    state
        .get_remote_static()
        .and_then(|s| s.try_into().ok())
        .ok_or(Error::Invalid)
}

pub struct Session {
    pub handshake_hash: Key,
    pub selected_flags: u8,
    pub peer: Key,
    transport: TransportState,
}

impl Session {
    fn new(state: HandshakeState, selected_flags: u8) -> Result<Self> {
        Ok(Self {
            handshake_hash: state
                .get_handshake_hash()
                .try_into()
                .map_err(|_| Error::Invalid)?,
            peer: remote_key(&state)?,
            selected_flags,
            transport: state.into_transport_mode()?,
        })
    }

    pub fn seal(&mut self, frame: &Frame) -> Result<Vec<u8>> {
        let mut plain = Vec::new();
        frame.encode_into(&mut plain)?;
        self.seal_plain(&plain)
    }

    fn seal_plain(&mut self, plain: &[u8]) -> Result<Vec<u8>> {
        let mut wire = vec![0; plain.len() + 16];
        self.transport.write_message(plain, &mut wire)?;
        Ok(wire)
    }

    /// The first byte is headroom. The local reader fills the rest directly.
    pub fn seal_data(&mut self, buffer: &mut [u8]) -> Result<Vec<u8>> {
        if !(1..=1 + MAX_PAYLOAD).contains(&buffer.len()) {
            return Err(Error::Invalid);
        }
        buffer[0] = 3;
        self.seal_plain(buffer)
    }

    pub fn open(&mut self, wire: &[u8]) -> Result<Frame> {
        let mut plain = Vec::new();
        self.open_into(wire, &mut plain)?;
        Frame::decode(&plain)
    }

    fn open_into(&mut self, wire: &[u8], plain: &mut Vec<u8>) -> Result<()> {
        if !(17..=MAX_WIRE).contains(&wire.len()) {
            return Err(Error::Invalid);
        }
        plain.resize(wire.len() - 16, 0);
        self.transport.read_message(wire, plain)?;
        Ok(())
    }

    pub fn open_tunnel<'a>(
        &mut self,
        wire: &[u8],
        plain: &'a mut Vec<u8>,
    ) -> Result<TunnelFrame<'a>> {
        self.open_into(wire, plain)?;
        match plain.as_slice() {
            [3, bytes @ ..] => Ok(TunnelFrame::Data(bytes)),
            [4] => Ok(TunnelFrame::Fin),
            [5] => Ok(TunnelFrame::Keepalive),
            _ => Err(Error::Invalid),
        }
    }

    pub fn verify_ready(&mut self, wire: &[u8]) -> Result<()> {
        if self.open(wire)? != Frame::Ready(self.handshake_hash) {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum TunnelFrame<'a> {
    Data(&'a [u8]),
    Fin,
    Keepalive,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    Ready(Key),
    ReadyAck { ok: u8, err: String },
    Data(Vec<u8>),
    Fin,
    Keepalive,
}

impl Frame {
    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        self.encode_into(&mut out)?;
        Ok(out)
    }

    pub fn encode_into(&self, out: &mut Vec<u8>) -> Result<()> {
        let (tag, payload): (u8, &[u8]) = match self {
            Self::Ready(hash) => (1, hash),
            Self::ReadyAck { ok, err } if *ok <= 1 && err.len() < MAX_PAYLOAD => {
                (2, err.as_bytes())
            }
            Self::Data(bytes) if bytes.len() <= MAX_PAYLOAD => (3, bytes),
            Self::Fin => (4, &[]),
            Self::Keepalive => (5, &[]),
            _ => return Err(Error::Invalid),
        };
        out.clear();
        out.reserve(payload.len() + 2);
        out.push(tag);
        if let Self::ReadyAck { ok, .. } = self {
            out.push(*ok);
        }
        out.extend_from_slice(payload);
        Ok(())
    }

    pub fn decode(plain: &[u8]) -> Result<Self> {
        if plain.len() > 1 + MAX_PAYLOAD {
            return Err(Error::Invalid);
        }
        Ok(match plain {
            [1, hash @ ..] => Self::Ready(hash.try_into().map_err(|_| Error::Invalid)?),
            [2, ok @ 0..=1, err @ ..] => Self::ReadyAck {
                ok: *ok,
                err: std::str::from_utf8(err).map_err(|_| Error::Invalid)?.into(),
            },
            [3, bytes @ ..] => Self::Data(bytes.to_vec()),
            [4] => Self::Fin,
            [5] => Self::Keepalive,
            _ => return Err(Error::Invalid),
        })
    }
}

#[cfg(test)]
mod tests;
