//! One pair, two independent flow-controlled directions and one Noise state.
//! No session lock is held across an await, including under backpressure.
use elo_relay_transport::ik::{
    FLAG_MUX_SSH, Frame, IkInitiator, Key, MAX_PAYLOAD, Session, TunnelFrame,
};
use futures_util::{SinkExt, StreamExt};
use std::{sync::Mutex, time::Duration};
use tokio::{
    io::{self, AsyncReadExt, AsyncWriteExt},
    time::{Instant, timeout, timeout_at},
};
use tokio_tungstenite::tungstenite::Message;

use crate::{
    Result, Stream,
    relay::{Socket, WRITE},
};

const PEER_IDLE: Duration = Duration::from_secs(65);
const KEEPALIVE: Duration = Duration::from_secs(20);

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
    let ssh = session.selected_flags == FLAG_MUX_SSH;
    let session = Mutex::new(session);
    let (mut tx, mut rx) = socket.split();
    let (mut reader, mut writer) = io::split(local);
    // Either FIN starts a bounded drain in the other direction. Only data
    // extends the drain, so long transfers can finish but idle pairs expire.
    let (finished, mut remote_fin) = tokio::sync::oneshot::channel();
    let (sent_fin, mut local_fin) = tokio::sync::oneshot::channel();
    let send = async {
        let mut data = vec![0; 1 + MAX_PAYLOAD];
        let period = Duration::from_secs(25);
        let mut heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut idle = Box::pin(tokio::time::sleep(KEEPALIVE));
        let mut sending = Some(sent_fin);
        let mut received_fin = false;
        while sending.is_some() || !received_fin {
            let packet = tokio::select! {
                _ = &mut remote_fin, if !received_fin => {
                    received_fin = true;
                    idle.as_mut().reset(Instant::now() + PEER_IDLE);
                    continue;
                }
                _ = heartbeat.tick(), if !received_fin => {
                    timeout(WRITE, tx.send(Message::Ping(Default::default()))).await??;
                    continue;
                }
                _ = &mut idle, if sending.is_some() => {
                    if received_fin {
                        return Err("local drain timed out after peer Fin".into());
                    }
                    session.lock().unwrap().seal(&Frame::Keepalive)?
                }
                n = reader.read(&mut data[1..]), if sending.is_some() => match n? {
                    0 => {
                        let _ = sending.take().unwrap().send(());
                        session.lock().unwrap().seal(&Frame::Fin)?
                    }
                    n => session.lock().unwrap().seal_data(&mut data[..=n])?,
                },
            };
            timeout(WRITE, tx.send(Message::binary(packet))).await??;
            idle.as_mut()
                .reset(Instant::now() + if received_fin { PEER_IDLE } else { KEEPALIVE });
        }
        Ok::<_, crate::Error>(())
    };
    let receive = async {
        let mut plain = Vec::new();
        let mut draining = false;
        let mut deadline = Instant::now() + PEER_IDLE;
        loop {
            let message = tokio::select! {
                _ = &mut local_fin, if !draining => {
                    draining = true;
                    deadline = Instant::now() + PEER_IDLE;
                    continue;
                }
                message = timeout_at(deadline, rx.next()) => message?.ok_or("missing Fin")??,
            };
            let packet = match message {
                Message::Binary(data) => data,
                Message::Ping(_) | Message::Pong(_) => {
                    // The relay answers Ping itself. Only mobile Core peers
                    // may omit encrypted heartbeats on a one-way connection.
                    if !ssh && !draining {
                        deadline = Instant::now() + PEER_IDLE;
                    }
                    continue;
                }
                _ => return Err("pair closed before Fin".into()),
            };
            let frame = session.lock().unwrap().open_tunnel(&packet, &mut plain)?;
            match frame {
                TunnelFrame::Data(bytes) => timeout(WRITE, writer.write_all(bytes)).await??,
                TunnelFrame::Keepalive if draining => continue,
                TunnelFrame::Keepalive => (),
                TunnelFrame::Fin => {
                    timeout(WRITE, writer.shutdown()).await??;
                    let _ = finished.send(());
                    return Ok::<_, crate::Error>(());
                }
            }
            deadline = Instant::now() + PEER_IDLE;
        }
    };
    tokio::try_join!(send, receive)?;
    Ok(())
}
