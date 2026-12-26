//! One pair, two independent flow-controlled directions and one Noise state.
//! No session lock is held across an await, including under backpressure.
use elo_relay_transport::ik::{
    FLAG_MUX_SSH, Frame, IkInitiator, Key, MAX_PAYLOAD, Session, TunnelFrame,
};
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
    // A mobile peer need not echo encrypted keepalives. Probe the relay
    // WebSocket independently, including during one-way uploads and after
    // local FIN. A dead socket still expires after 65s without a response.
    let (finished, mut remote_fin) = tokio::sync::oneshot::channel();
    let send = async {
        let mut data = vec![0; 1 + MAX_PAYLOAD];
        let period = Duration::from_secs(25);
        let mut heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut idle = Box::pin(tokio::time::sleep(Duration::from_secs(20)));
        let mut local_fin = false;
        let mut received_fin = false;
        while !local_fin || !received_fin {
            let packet = tokio::select! {
                _ = &mut remote_fin, if !received_fin => {
                    received_fin = true;
                    continue;
                }
                _ = heartbeat.tick(), if !received_fin => {
                    timeout(WRITE, tx.send(Message::Ping(Default::default()))).await??;
                    continue;
                }
                _ = &mut idle, if !local_fin => session.lock().unwrap().seal(&Frame::Keepalive)?,
                n = reader.read(&mut data[1..]), if !local_fin => match n? {
                    0 => {
                        local_fin = true;
                        session.lock().unwrap().seal(&Frame::Fin)?
                    }
                    n => session.lock().unwrap().seal_data(&mut data[..=n])?,
                },
            };
            timeout(WRITE, tx.send(Message::binary(packet))).await??;
            idle.as_mut()
                .reset(tokio::time::Instant::now() + Duration::from_secs(20));
        }
        Ok::<_, crate::Error>(())
    };
    let receive = async {
        let mut plain = Vec::new();
        loop {
            let packet = match timeout(Duration::from_secs(65), rx.next())
                .await?
                .ok_or("missing Fin")??
            {
                Message::Binary(data) => data,
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => return Err("pair closed before Fin".into()),
            };
            let frame = session.lock().unwrap().open_tunnel(&packet, &mut plain)?;
            match frame {
                TunnelFrame::Data(bytes) => timeout(WRITE, writer.write_all(bytes)).await??,
                TunnelFrame::Keepalive => (),
                TunnelFrame::Fin => {
                    writer.shutdown().await?;
                    let _ = finished.send(());
                    return Ok::<_, crate::Error>(());
                }
            }
        }
    };
    tokio::try_join!(send, receive)?;
    Ok(())
}
