import { x25519 } from "@noble/curves/ed25519.js";
import { respondRelayNoise, startRelayNoise } from "./noise-nk";
import { decodeMuxFrame, encodeMuxFrame, type MuxFrame, StreamMuxSession } from "./stream-mux";

export function muxPair(deliver?: (frame: MuxFrame) => Promise<void>) {
  const secret = x25519.utils.randomSecretKey();
  const first = startRelayNoise(x25519.getPublicKey(secret), "mac", "interactive");
  const reply = respondRelayNoise(secret, "mac", "interactive", first.message);
  const init = first.finish(reply.message).transport;
  // A second copy of the handshake is intentionally avoided. The observer sees
  // encoded frames by recording the receive-side decoded input.
  const fromClient: MuxFrame[] = [];
  const fromServer: MuxFrame[] = [];
  const originalClientOpen = init.open.bind(init);
  init.open = (data) => {
    const plain = originalClientOpen(data);
    fromServer.push(decodeMuxFrame(plain));
    return plain;
  };
  const originalServerOpen = reply.transport.open.bind(reply.transport);
  reply.transport.open = (data) => {
    const plain = originalServerOpen(data);
    fromClient.push(decodeMuxFrame(plain));
    return plain;
  };
  const client: StreamMuxSession = new StreamMuxSession("initiator", init, {
    send: async (message) => {
      server.receive(message);
      if (deliver && fromClient.at(-1)) await deliver(fromClient.at(-1)!);
    },
    close: () => server.close(),
  });
  const server = new StreamMuxSession("responder", reply.transport, {
    send: async (message) => { client.receive(message); },
    close: () => client.close(),
  });
  return { client, server, fromClient, fromServer, sendClientFrame: (frame: MuxFrame) => server.receive(init.seal(encodeMuxFrame(frame))) };
}
