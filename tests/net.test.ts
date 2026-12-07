import { describe, expect, test } from 'bun:test';
import {
  FrameDecoder,
  LineDecoder,
  SecureSession,
  acceptHello,
  createHello,
  finishHandshake,
} from '../src/net/secure-channel.ts';
import { createWallet } from '../src/crypto/wallet.ts';
import { concatBytes, utf8 } from '../src/core/bytes.ts';
import { TcpTransport } from '../src/net/tcp.ts';
import type { WireMessage } from '../src/node/wire.ts';

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function handshakePair() {
  const alice = createWallet();
  const bob = createWallet();
  const hello = createHello(alice);
  const accepted = acceptHello(hello.line, bob);
  const initiatorKeys = finishHandshake(accepted.reply, hello.state);
  return { alice, bob, hello, accepted, initiatorKeys };
}

describe('encrypted peer channel (ML-KEM-768 + ChaCha20-Poly1305)', () => {
  test('both sides derive the same session and can talk both ways', async () => {
    const { alice, bob, accepted, initiatorKeys } = await handshakePair();
    // Each side learns the OTHER side's identity address, never its own.
    expect(initiatorKeys.peerAddress).toBe(bob.address);
    expect(accepted.keys.peerAddress).toBe(alice.address);

    const initiator = new SecureSession(initiatorKeys);
    const responder = new SecureSession(accepted.keys);

    const forward = responder.decrypt(initiator.encrypt(utf8('prevote height 4')));
    expect(forward).not.toBeNull();
    expect(new TextDecoder().decode(forward as Uint8Array)).toBe('prevote height 4');

    const backward = initiator.decrypt(responder.encrypt(utf8('precommit height 4')));
    expect(new TextDecoder().decode(backward as Uint8Array)).toBe('precommit height 4');
  });

  test('a tampered frame is rejected, not silently accepted', async () => {
    const { accepted, initiatorKeys } = await handshakePair();
    const initiator = new SecureSession(initiatorKeys);
    const responder = new SecureSession(accepted.keys);
    const frame = initiator.encrypt(utf8('transfer 1000 QVX'));
    const tampered = new Uint8Array(frame);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] as number) ^ 0xff;
    expect(responder.decrypt(tampered)).toBeNull();
  });

  test('a third party cannot impersonate a validator', async () => {
    const alice = createWallet();
    const bob = createWallet();
    const mallory = createWallet();
    const hello = createHello(alice);
    // Mallory edits the identity key but cannot produce a matching signature.
    const forged = JSON.parse(hello.line) as Record<string, string>;
    forged.identity = mallory.publicKey;
    expect(() => acceptHello(JSON.stringify(forged), bob)).toThrow(/signature/);
  });

  test('a replayed acknowledgement for another session is rejected', async () => {
    const alice = createWallet();
    const bob = createWallet();
    const carol = createWallet();
    void carol;
    const first = createHello(alice);
    const second = createHello(alice); // a different ephemeral KEM key and nonce
    const accepted = acceptHello(first.line, bob);
    expect(() => finishHandshake(accepted.reply, second.state)).toThrow(/signature/);
  });

  test('frame and line decoders reassemble split network chunks', async () => {
    const { accepted, initiatorKeys } = await handshakePair();
    const initiator = new SecureSession(initiatorKeys);
    const frames = [initiator.encrypt(utf8('one')), initiator.encrypt(utf8('twö')), initiator.encrypt(utf8('three'))];
    const stream = concatBytes(...frames);
    const decoder = new FrameDecoder();
    expect(decoder.push(stream.slice(0, 7))).toHaveLength(0);
    expect(decoder.push(stream.slice(7, 13))).toHaveLength(0);
    const rest = decoder.push(stream.slice(13));
    expect(rest).toHaveLength(3);
    const responder = new SecureSession(accepted.keys);
    expect(rest.map((frame) => new TextDecoder().decode(responder.decrypt(frame) as Uint8Array))).toEqual(['one', 'twö', 'three']);

    const lines = new LineDecoder();
    expect(lines.push(utf8('{"a":1}\n{"b"'))).toEqual(['{"a":1}']);
    expect(lines.push(utf8(':2}\n'))).toEqual(['{"b":2}']);
  });
});

describe('TCP transport', () => {
  test('two transports establish an encrypted link and exchange messages', async () => {
    const portA = 23000 + Math.floor(Math.random() * 10000);
    const portB = portA + 1;
    const alice = createWallet();
    const bob = createWallet();
    const a = new TcpTransport({ port: portA, identity: alice, peers: [`127.0.0.1:${portB}`] });
    const b = new TcpTransport({ port: portB, identity: bob });

    const received: { message: WireMessage; from: string }[] = [];
    b.onMessage((message, from) => received.push({ message, from }));
    b.onPeerReady(() => {});
    a.onMessage(() => {});

    await b.start();
    await a.start();
    try {
      await waitFor(() => a.peerCount() === 1 && b.peerCount() === 1, 15_000, 'encrypted handshake');
      expect(a.peers()).toContain(bob.address);
      expect(b.peers()).toContain(alice.address);

      a.send(bob.address, { t: 'ping', nonce: 42 });
      await waitFor(() => received.length > 0, 10_000, 'a message');
      expect(received[0]?.message).toEqual({ t: 'ping', nonce: 42 });
      expect(received[0]?.from).toBe(alice.address);
    } finally {
      await a.stop();
      await b.stop();
    }
  }, 30_000);
});
