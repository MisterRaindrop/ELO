use super::*;

#[test]
fn mutual_auth_fresh_ready_and_duplex_frames() {
    let (server, host_pub) = generate_keypair().unwrap();
    let (client, client_pub) = generate_keypair().unwrap();
    assert_eq!(public_key(&server), host_pub);
    let (init, one) = IkInitiator::start(&client, &host_pub, "space", "host", 7).unwrap();
    assert_eq!(&one[..2], &[2, 1]);
    let respond =
        || IkResponder::respond(&server, "space", "host", &one, 12, |k| *k == client_pub).unwrap();
    let (two, mut host) = respond();
    assert_eq!(&two[..2], &[2, 2]);
    let mut mac = init.finish(&two).unwrap();
    assert_eq!(mac.selected_flags, 4);
    assert_eq!(host.selected_flags, 4);
    assert_eq!(mac.peer, host_pub);
    assert_eq!(host.peer, client_pub);
    assert_eq!(mac.handshake_hash, host.handshake_hash);
    let ready = mac.seal(&Frame::Ready(mac.handshake_hash)).unwrap();
    let (_, mut replay) = respond();
    assert_ne!(replay.handshake_hash, host.handshake_hash);
    assert!(replay.verify_ready(&ready).is_err());
    host.verify_ready(&ready).unwrap();
    assert!(host.verify_ready(&ready).is_err());
    let ack = Frame::ReadyAck {
        ok: 1,
        err: String::new(),
    };
    assert_eq!(mac.open(&host.seal(&ack).unwrap()).unwrap(), ack);
    let data = vec![42; MAX_PAYLOAD * 3 + 123];
    assert!(mac.seal(&Frame::Data(data.clone())).is_err());
    let mut out = Vec::new();
    for part in data.chunks(MAX_PAYLOAD) {
        let packet = mac.seal(&Frame::Data(part.to_vec())).unwrap();
        let Frame::Data(bytes) = host.open(&packet).unwrap() else {
            panic!()
        };
        out.extend(bytes);
    }
    assert_eq!(out, data);
    assert_eq!(
        host.open(&mac.seal(&Frame::Fin).unwrap()).unwrap(),
        Frame::Fin
    );
    for frame in [Frame::Keepalive, Frame::Data(vec![0, 255]), Frame::Fin] {
        assert_eq!(mac.open(&host.seal(&frame).unwrap()).unwrap(), frame);
    }
}

#[test]
fn rejects_wrong_keys_wrong_context_tampering_and_unlisted_clients() {
    let (host, pk) = generate_keypair().unwrap();
    let (other, _) = generate_keypair().unwrap();
    let (client, _) = generate_keypair().unwrap();
    let (init, first) = IkInitiator::start(&client, &pk, "s", "h", 7).unwrap();
    assert!(IkInitiator::start(&client, &[0; 32], "s", "h", 0).is_err());
    for (key, s, h) in [(&other, "s", "h"), (&host, "s2", "h"), (&host, "s", "h2")] {
        assert!(IkResponder::respond(key, s, h, &first, 7, |_| panic!()).is_err());
    }
    assert!(matches!(
        IkResponder::respond(&host, "s", "h", &first, 7, |_| false),
        Err(Error::Unauthorized)
    ));
    for pos in [0, 1, 2, 50, MSG1 - 20, MSG1 - 1] {
        let mut corrupt = first;
        corrupt[pos] ^= 1;
        assert!(IkResponder::respond(&host, "s", "h", &corrupt, 7, |_| panic!()).is_err());
    }
    let (mut second, _) = IkResponder::respond(&host, "s", "h", &first, 7, |_| true).unwrap();
    second[MSG2 - 20] ^= 1;
    assert!(init.finish(&second).is_err());
}

#[test]
fn rejects_malformed_frames_and_wrong_confirmation() {
    for bytes in [
        &[][..],
        &[1, 2],
        &[2],
        &[2, 2],
        &[2, 0, 255],
        &[4, 0],
        &[5, 1],
        &[6],
    ] {
        assert!(Frame::decode(bytes).is_err());
    }
    assert!(Frame::decode(&vec![3; MAX_PAYLOAD + 2]).is_err());
    let (host, pk) = generate_keypair().unwrap();
    let (client, _) = generate_keypair().unwrap();
    let (init, first) = IkInitiator::start(&client, &pk, "s", "h", 0).unwrap();
    let (second, mut server) = IkResponder::respond(&host, "s", "h", &first, 7, |_| true).unwrap();
    let mut client = init.finish(&second).unwrap();
    assert!(
        server
            .verify_ready(&client.seal(&Frame::Ready([0; 32])).unwrap())
            .is_err()
    );
}
