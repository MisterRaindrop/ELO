//! One pair, two independent flow-controlled directions and one Noise state.
//! No session lock is held across an await, including under backpressure.
use elo_relay_transport::ik::{FLAG_MUX_SSH, Frame, IkInitiator, Key, MAX_PAYLOAD, Session};
use futures_util::{SinkExt, StreamExt};
use std::{sync::Mutex, time::Duration};
use tokio::{
    io::{self, AsyncReadExt, AsyncWriteExt},
    time::timeout,
};
use tokio_tungstenite::tungstenite::Message;

use crate::{
    Result, Stream,
    relay::{Socket, WRITE},
};

pub async fn binary(ws: &mut Socket) -> Result<Vec<u8>> {
    while let Some(message) = ws.next().await {
        match message? {
            Message::Binary(bytes) => return Ok(bytes.to_vec()),
            Message::Ping(_) => ws.flush().await?,
            Message::Pong(_) => (),
            _ => return Err("expected binary IK message".into()),
        }
    }
    Err("pair closed before confirmation".into())
}

pub async fn initiate(
    ws: &mut Socket,
    private: &Key,
    public: &Key,
    space: &str,
    host: &str,
) -> Result<Session> {
    let (init, msg) = IkInitiator::start(private, public, space, host, FLAG_MUX_SSH)?;
    ws.send(Message::binary(msg.to_vec())).await?;
    let mut session = init.finish_strict(&binary(ws).await?)?;
    let ready = session.seal(&Frame::Ready(session.handshake_hash))?;
    ws.send(Message::binary(ready)).await?;
    match session.open(&binary(ws).await?)? {
        Frame::ReadyAck { ok: 1, err } if err.is_empty() => Ok(session),
        Frame::ReadyAck { .. } => Err("remote loopback unavailable".into()),
        _ => Err("missing ReadyAck".into()),
    }
}

pub async fn confirm(ws: &mut Socket, session: &mut Session) -> Result<()> {
    let ready = timeout(Duration::from_secs(5), binary(ws)).await??;
    session.verify_ready(&ready)?;
    Ok(())
}

pub async fn bridge(socket: Socket, session: Session, local: impl Stream) -> Result<()> {
    let session = Mutex::new(session);
    let (mut tx, mut rx) = socket.split();
    let (mut reader, mut writer) = io::split(local);
    let send = async {
        let mut data = vec![0; MAX_PAYLOAD];
        loop {
            let frame = match timeout(Duration::from_secs(20), reader.read(&mut data)).await {
                Ok(Ok(0)) => Frame::Fin,
                Ok(Ok(n)) => Frame::Data(data[..n].to_vec()),
                Ok(Err(err)) => return Err(err.into()),
                Err(_) => Frame::Keepalive,
            };
            let packet = session.lock().unwrap().seal(&frame)?;
            timeout(WRITE, tx.send(Message::binary(packet))).await??;
            if frame == Frame::Fin {
                return Ok::<_, crate::Error>(());
            }
        }
    };
    let receive = async {
        loop {
            let packet = match timeout(Duration::from_secs(65), rx.next())
                .await?
                .ok_or("missing Fin")??
            {
                Message::Binary(data) => data,
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => return Err("pair closed before Fin".into()),
            };
            let frame = session.lock().unwrap().open(&packet)?;
            match frame {
                Frame::Data(bytes) => timeout(WRITE, writer.write_all(&bytes)).await??,
                Frame::Keepalive => (),
                Frame::Fin => {
                    writer.shutdown().await?;
                    return Ok::<_, crate::Error>(());
                }
                _ => return Err("unexpected handshake frame".into()),
            }
        }
    };
    tokio::try_join!(send, receive)?;
    Ok(())
}
