use serde::{Deserialize, Serialize};
use snow::{Builder, HandshakeState, TransportState};

/// NK only. Both parties must select this bit before raising mux limits.
pub const FLAG_WIDE_MUX: u8 = 0x04;
pub const MAX_MESSAGE: usize = 65_535;
const MAX_PLAINTEXT: usize = MAX_MESSAGE - 17;
const PROTOCOL: &str = "Noise_NK_25519_ChaChaPoly_SHA256";
const HANDSHAKE_BYTES: usize = 52;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelayKind {
    Interactive,
    Bulk,
    Video,
}

impl RelayKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Interactive => "interactive",
            Self::Bulk => "bulk",
            Self::Video => "video",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum NoiseError {
    #[error("invalid relay Noise message")]
    InvalidMessage,
    #[error("invalid relay Noise identity")]
    InvalidIdentity,
    #[error("relay Noise cryptographic operation failed")]
    Crypto(#[from] snow::Error),
}

fn builder() -> Builder<'static> {
    Builder::new(PROTOCOL.parse().expect("valid Noise protocol"))
}

pub fn generate_keypair() -> Result<snow::Keypair, NoiseError> {
    Ok(builder().generate_keypair()?)
}

fn prologue(server_id: &str, kind: RelayKind) -> Result<String, NoiseError> {
    if !super::valid_identifier(server_id) {
        return Err(NoiseError::InvalidIdentity);
    }
    Ok(format!(
        "moshi-relay-e2ee/1\0{server_id}\0{}",
        kind.as_str()
    ))
}

pub struct Initiator {
    state: HandshakeState,
    offered_flags: u8,
}

pub struct Handshake {
    pub transport: NoiseTransport,
    pub handshake_hash: [u8; 32],
    pub selected_flags: u8,
}

impl Initiator {
    pub fn start(
        public_key: &[u8; 32],
        server_id: &str,
        kind: RelayKind,
        offered_flags: u8,
    ) -> Result<(Self, [u8; HANDSHAKE_BYTES]), NoiseError> {
        let prologue = prologue(server_id, kind)?;
        let mut state = builder()
            .prologue(prologue.as_bytes())?
            .remote_public_key(public_key)?
            .build_initiator()?;
        let message = write_handshake(&mut state, 1, offered_flags)?;
        Ok((
            Self {
                state,
                offered_flags,
            },
            message,
        ))
    }

    pub fn finish(mut self, message: &[u8]) -> Result<Handshake, NoiseError> {
        let flags = read_handshake(&mut self.state, 2, message)?;
        if flags & !self.offered_flags != 0 {
            return Err(NoiseError::InvalidMessage);
        }
        finish(self.state, flags)
    }
}

pub fn respond(
    private_key: &[u8; 32],
    server_id: &str,
    kind: RelayKind,
    input: &[u8],
    supported_flags: u8,
) -> Result<([u8; HANDSHAKE_BYTES], Handshake), NoiseError> {
    let prologue = prologue(server_id, kind)?;
    let mut state = builder()
        .prologue(prologue.as_bytes())?
        .local_private_key(private_key)?
        .build_responder()?;
    let flags = read_handshake(&mut state, 1, input)? & supported_flags;
    let reply = write_handshake(&mut state, 2, flags)?;
    Ok((reply, finish(state, flags)?))
}

fn write_handshake(
    state: &mut HandshakeState,
    kind: u8,
    flags: u8,
) -> Result<[u8; HANDSHAKE_BYTES], NoiseError> {
    let mut message = [0; HANDSHAKE_BYTES];
    message[..2].copy_from_slice(&[kind, 1]);
    let length = state.write_message(&[1, flags], &mut message[2..])?;
    if length != HANDSHAKE_BYTES - 2 {
        return Err(NoiseError::InvalidMessage);
    }
    Ok(message)
}

fn read_handshake(state: &mut HandshakeState, kind: u8, message: &[u8]) -> Result<u8, NoiseError> {
    if message.len() != HANDSHAKE_BYTES || message[..2] != [kind, 1] {
        return Err(NoiseError::InvalidMessage);
    }
    let mut payload = [0; 2];
    if state.read_message(&message[2..], &mut payload)? != 2 || payload[0] != 1 {
        return Err(NoiseError::InvalidMessage);
    }
    Ok(payload[1])
}

fn finish(state: HandshakeState, selected_flags: u8) -> Result<Handshake, NoiseError> {
    let handshake_hash = state
        .get_handshake_hash()
        .try_into()
        .map_err(|_| NoiseError::InvalidMessage)?;
    Ok(Handshake {
        transport: NoiseTransport(state.into_transport_mode()?, selected_flags),
        handshake_hash,
        selected_flags,
    })
}

pub struct NoiseTransport(TransportState, u8);

impl NoiseTransport {
    pub fn wide_mux(&self) -> bool {
        self.1 & FLAG_WIDE_MUX != 0
    }

    pub fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let mut wire = Vec::new();
        self.seal_into(plaintext, &mut wire)?;
        Ok(wire)
    }

    pub fn seal_into(&mut self, plaintext: &[u8], wire: &mut Vec<u8>) -> Result<(), NoiseError> {
        if plaintext.len() > MAX_PLAINTEXT {
            return Err(NoiseError::InvalidMessage);
        }
        wire.resize(plaintext.len() + 17, 0);
        wire[0] = 3;
        self.0.write_message(plaintext, &mut wire[1..])?;
        Ok(())
    }

    pub fn open(&mut self, wire: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let mut plaintext = Vec::new();
        self.open_into(wire, &mut plaintext)?;
        Ok(plaintext)
    }

    pub fn open_into(&mut self, wire: &[u8], plaintext: &mut Vec<u8>) -> Result<(), NoiseError> {
        if !(17..=MAX_MESSAGE).contains(&wire.len()) || wire[0] != 3 {
            return Err(NoiseError::InvalidMessage);
        }
        plaintext.resize(wire.len() - 17, 0);
        let length = self.0.read_message(&wire[1..], plaintext)?;
        plaintext.truncate(length);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wider_windows_require_both_peers_and_reuse_transport_buffers() {
        let keys = generate_keypair().unwrap();
        let private = keys.private.try_into().unwrap();
        let public = keys.public.try_into().unwrap();
        let mut wire = Vec::with_capacity(MAX_MESSAGE);
        let mut clear = Vec::with_capacity(MAX_PLAINTEXT);
        let buffers = (wire.as_ptr(), clear.as_ptr());
        for (offer, support) in [
            (0, FLAG_WIDE_MUX),
            (FLAG_WIDE_MUX, 0),
            (FLAG_WIDE_MUX, FLAG_WIDE_MUX),
        ] {
            let (start, first) =
                Initiator::start(&public, "mac", RelayKind::Interactive, offer).unwrap();
            let (second, mut server) =
                respond(&private, "mac", RelayKind::Interactive, &first, support).unwrap();
            let mut client = start.finish(&second).unwrap();
            assert_eq!(client.transport.wide_mux(), offer & support != 0);
            assert_eq!(server.transport.wide_mux(), client.transport.wide_mux());
            for size in [MAX_PLAINTEXT, 1, 4096] {
                let data = vec![42; size];
                client.transport.seal_into(&data, &mut wire).unwrap();
                server.transport.open_into(&wire, &mut clear).unwrap();
                assert_eq!(clear, data);
                assert_eq!((wire.as_ptr(), clear.as_ptr()), buffers);
            }
        }
    }

    #[test]
    fn matches_shared_ios_and_typescript_wire_fixture() {
        use crate::mux::MuxFrame;

        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/moshi-noise-nk-vectors.json"
        ))
        .unwrap();
        let vector = &fixture["vectors"][0];
        let wire = &fixture["moshi"];
        let bytes = |value: &serde_json::Value| hex::decode(value.as_str().unwrap()).unwrap();
        let static_private = bytes(&vector["resp_static"]);
        let static_public = bytes(&vector["init_remote_static"]);
        let client_ephemeral = bytes(&vector["init_ephemeral"]);
        let server_ephemeral = bytes(&vector["resp_ephemeral"]);
        let intro = prologue(wire["serverId"].as_str().unwrap(), RelayKind::Interactive).unwrap();
        assert_eq!(intro.as_bytes(), bytes(&wire["prologue"]));
        let mut client = builder()
            .fixed_ephemeral_key_for_testing_only(&client_ephemeral)
            .remote_public_key(&static_public)
            .unwrap()
            .prologue(intro.as_bytes())
            .unwrap()
            .build_initiator()
            .unwrap();
        let mut server = builder()
            .fixed_ephemeral_key_for_testing_only(&server_ephemeral)
            .local_private_key(&static_private)
            .unwrap()
            .prologue(intro.as_bytes())
            .unwrap()
            .build_responder()
            .unwrap();
        let offered = wire["offered"].as_u64().unwrap() as u8;
        let selected = wire["selected"].as_u64().unwrap() as u8;
        let first = write_handshake(&mut client, 1, offered).unwrap();
        assert_eq!(first.as_slice(), bytes(&wire["init"]));
        assert_eq!(read_handshake(&mut server, 1, &first).unwrap(), offered);
        let second = write_handshake(&mut server, 2, selected).unwrap();
        assert_eq!(second.as_slice(), bytes(&wire["response"]));
        let mut client = Initiator {
            state: client,
            offered_flags: offered,
        }
        .finish(&second)
        .unwrap();
        let mut server = finish(server, selected).unwrap();
        assert_eq!(
            client.handshake_hash.as_slice(),
            bytes(&wire["handshakeHash"])
        );
        for (index, vector) in wire["frames"].as_array().unwrap().iter().enumerate() {
            let (send, receive) = if index % 2 == 0 {
                (&mut client.transport, &mut server.transport)
            } else {
                (&mut server.transport, &mut client.transport)
            };
            let frame = MuxFrame::decode(&bytes(&vector["frame"])).unwrap();
            let packet = send.seal(&frame.encode().unwrap()).unwrap();
            assert_eq!(packet, bytes(&vector["wire"]));
            assert_eq!(
                MuxFrame::decode(&receive.open(&packet).unwrap()).unwrap(),
                frame
            );
        }
    }

    #[test]
    fn encrypted_handshake_and_transport() {
        let keys = generate_keypair().unwrap();
        let private = keys.private.try_into().unwrap();
        let public = keys.public.try_into().unwrap();
        let (initiator, first) =
            Initiator::start(&public, "mac", RelayKind::Interactive, 0b11).unwrap();
        assert_eq!(first[..2], [1, 1]);
        assert!(respond(&private, "mac", RelayKind::Video, &first, 0).is_err());
        let (second, mut responder) =
            respond(&private, "mac", RelayKind::Interactive, &first, 0b10).unwrap();
        let mut initiator = initiator.finish(&second).unwrap();
        assert_eq!(initiator.selected_flags, 0b10);
        assert_eq!(initiator.handshake_hash, responder.handshake_hash);
        let packet = initiator.transport.seal(b"hello").unwrap();
        assert_eq!(packet[0], 3);
        assert_eq!(responder.transport.open(&packet).unwrap(), b"hello");
        assert!(responder.transport.open(&packet).is_err());
        let reply = responder.transport.seal(b"world").unwrap();
        assert_eq!(initiator.transport.open(&reply).unwrap(), b"world");
    }
}
