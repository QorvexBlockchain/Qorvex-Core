/**
 * TCP transport: real validator-to-validator links on 127.0.0.1.
 *
 * Every connection starts with the ML-KEM-768 / ML-DSA-65 handshake from
 * secure-channel.ts and then carries ChaCha20-Poly1305 encrypted JSON messages.
 * Peers are identified by their long-term wallet address, not by IP, so a peer that
 * restarts on a new port is still recognised as the same validator.
 *
 * Prototype limitations: no peer discovery (you list peers), no banning, no
 * connection limits, no TLS fallback. Bind to 127.0.0.1 for local testnets only.
 */

import type { Transport, WireMessage } from '../node/wire.ts';
import { concatBytes, utf8, type Bytes } from '../core/bytes.ts';
import {
  FrameDecoder,
  SecureSession,
  acceptHello,
  createHello,
  finishHandshake,
  type InitiatorState,
  type SessionKeys,
} from './secure-channel.ts';
import type { Wallet } from '../crypto/wallet.ts';

export interface TcpTransportOptions {
  port: number;
  identity: Wallet;
  hostname?: string;
  /** "host:port" strings to dial. */
  peers?: string[];
  log?: (level: 'info' | 'warn', message: string) => void;
  reconnectMs?: number;
}

interface BunSocketLike {
  write(data: Uint8Array | string): number;
  flush?: () => void;
  end?: () => void;
}

type Role = 'initiator' | 'responder';

export class TcpPeer {
  private socket: BunSocketLike | null = null;
  private session: SecureSession | null = null;
  private initiator: InitiatorState | null = null;
  private buffer: Bytes = new Uint8Array(0);
  private frames: FrameDecoder | null = null;
  private closed = false;

  constructor(
    private readonly owner: TcpTransport,
    private readonly role: Role,
    private readonly identity: Wallet,
    readonly target: string,
  ) {}

  get peerAddress(): string | null {
    return this.session?.peerAddress ?? null;
  }

  get isReady(): boolean {
    return this.session !== null && !this.closed;
  }

  attach(socket: BunSocketLike): void {
    this.socket = socket;
    if (this.role === 'initiator') {
      const hello = createHello(this.identity);
      this.initiator = hello.state;
      this.write(utf8(`${hello.line}\n`));
    }
  }

  private write(bytes: Bytes): void {
    if (!this.socket || this.closed) return;
    try {
      this.socket.write(bytes);
      this.socket.flush?.();
    } catch {
      this.close();
    }
  }

  send(message: WireMessage): void {
    if (!this.session) return;
    this.write(this.session.encrypt(utf8(JSON.stringify(message))));
  }

  feed(chunk: Bytes): void {
    if (this.closed) return;
    if (!this.session) {
      this.buffer = concatBytes(this.buffer, chunk);
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) {
        if (this.buffer.length > 200_000) this.close();
        return;
      }
      const line = new TextDecoder().decode(this.buffer.slice(0, newline));
      const leftover = this.buffer.slice(newline + 1);
      this.buffer = new Uint8Array(0);
      try {
        if (this.role === 'initiator') {
          if (!this.initiator) throw new Error('initiator has no pending handshake state');
          this.upgrade(finishHandshake(line, this.initiator));
        } else {
          const accepted = acceptHello(line, this.identity);
          this.write(utf8(`${accepted.reply}\n`));
          this.upgrade(accepted.keys);
        }
      } catch (error) {
        this.owner.log('warn', `handshake failed with ${this.target}: ${(error as Error).message}`);
        this.close();
        return;
      }
      if (leftover.length > 0) this.feedFrames(leftover);
      return;
    }
    this.feedFrames(chunk);
  }

  private upgrade(keys: SessionKeys): void {
    this.session = new SecureSession(keys);
    this.frames = new FrameDecoder();
    this.owner.notifyPeerReady(this);
  }

  private feedFrames(chunk: Bytes): void {
    if (!this.session || !this.frames) return;
    try {
      for (const frame of this.frames.push(chunk)) {
        const plaintext = this.session.decrypt(frame);
        if (!plaintext) {
          this.owner.log('warn', `dropped a frame that failed authentication (peer ${this.target})`);
          continue;
        }
        let message: WireMessage;
        try {
          message = JSON.parse(new TextDecoder().decode(plaintext)) as WireMessage;
        } catch {
          this.owner.log('warn', 'dropped a frame with invalid JSON');
          continue;
        }
        this.owner.notifyMessage(message, this.peerAddress ?? this.target);
      }
    } catch (error) {
      this.owner.log('warn', `framing error from ${this.target}: ${(error as Error).message}`);
      this.close();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket?.end?.();
    } catch {
      // socket was already torn down
    }
    this.owner.onPeerClosed(this);
  }
}

export class TcpTransport implements Transport {
  private server: { stop(force?: boolean): void } | null = null;
  private readonly connections = new Set<TcpPeer>();
  private readonly bySocket = new WeakMap<object, TcpPeer>();
  private readonly messageHandlers: ((message: WireMessage, from: string) => void)[] = [];
  private readonly readyHandlers: ((peer: string) => void)[] = [];
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;
  readonly log: (level: 'info' | 'warn', message: string) => void;

  constructor(private readonly options: TcpTransportOptions) {
    this.log = options.log ?? (() => {});
  }

  async start(): Promise<void> {
    const hostname = this.options.hostname ?? '127.0.0.1';
    this.server = Bun.listen({
      hostname,
      port: this.options.port,
      socket: {
        open: (socket) => {
          if (this.stopped) {
            socket.end();
            return;
          }
          const peer = new TcpPeer(this, 'responder', this.options.identity, `inbound:${socket.remoteAddress ?? 'unknown'}`);
          this.connections.add(peer);
          this.bySocket.set(socket, peer);
          peer.attach(socket as unknown as BunSocketLike);
        },
        data: (socket, data) => {
          this.bySocket.get(socket)?.feed(new Uint8Array(data));
        },
        close: (socket) => {
          this.bySocket.get(socket)?.close();
        },
        error: (socket, error) => {
          this.log('warn', `inbound connection error: ${error.message}`);
          this.bySocket.get(socket)?.close();
        },
      },
    });
    this.log('info', `listening for peers on ${hostname}:${this.options.port}`);
    for (const target of this.options.peers ?? []) void this.dial(target);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const peer of [...this.connections]) peer.close();
    this.server?.stop(true);
    this.server = null;
  }

  isReady(): boolean {
    return [...this.connections].some((peer) => peer.isReady);
  }

  private async dial(target: string): Promise<void> {
    if (this.stopped) return;
    const [hostname, portText] = target.split(':');
    const port = Number(portText);
    if (!hostname || !Number.isInteger(port) || port <= 0) {
      this.log('warn', `invalid peer address "${target}" (expected host:port)`);
      return;
    }
    if (this.hasPeerTo(target)) return;
    const peer = new TcpPeer(this, 'initiator', this.options.identity, target);
    this.connections.add(peer);
    try {
      const socket = await Bun.connect({
        hostname,
        port,
        socket: {
          open: (s) => {
            this.bySocket.set(s, peer);
            peer.attach(s as unknown as BunSocketLike);
          },
          data: (s, data) => {
            this.bySocket.get(s)?.feed(new Uint8Array(data));
          },
          close: (s) => {
            this.bySocket.get(s)?.close();
          },
          error: (s, error) => {
            this.log('warn', `connection to ${target} failed: ${error.message}`);
            this.bySocket.get(s)?.close();
          },
        },
      });
      this.bySocket.set(socket, peer);
    } catch (error) {
      this.log('warn', `could not reach ${target}: ${(error as Error).message}`);
      this.connections.delete(peer);
      this.scheduleReconnect(target);
    }
  }

  private hasPeerTo(target: string): boolean {
    for (const peer of this.connections) {
      if (peer.isReady && peer.target === target) return true;
    }
    return false;
  }

  private scheduleReconnect(target: string): void {
    if (this.stopped || this.reconnectTimers.has(target)) return;
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(target);
      void this.dial(target);
    }, this.options.reconnectMs ?? 3_000);
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
    this.reconnectTimers.set(target, timer);
  }

  notifyPeerReady(peer: TcpPeer): void {
    const address = peer.peerAddress;
    if (!address) return;
    this.log('info', `encrypted channel established with ${address.slice(0, 16)}…`);
    for (const handler of this.readyHandlers) handler(address);
  }

  onPeerClosed(peer: TcpPeer): void {
    this.connections.delete(peer);
    if (!this.stopped && !peer.target.startsWith('inbound:')) this.scheduleReconnect(peer.target);
  }

  notifyMessage(message: WireMessage, from: string): void {
    for (const handler of this.messageHandlers) handler(message, from);
  }

  broadcast(message: WireMessage, exceptPeer?: string): void {
    // Two nodes that dial each other can end up with two connections. Send once per
    // peer address so votes are not duplicated on the wire.
    const sent = new Set<string>();
    for (const peer of this.connections) {
      if (!peer.isReady) continue;
      const address = peer.peerAddress;
      if (!address || address === exceptPeer || sent.has(address)) continue;
      sent.add(address);
      peer.send(message);
    }
  }

  send(peerAddress: string, message: WireMessage): void {
    for (const peer of this.connections) {
      if (peer.isReady && peer.peerAddress === peerAddress) {
        peer.send(message);
        return;
      }
    }
  }

  peerCount(): number {
    return this.peers().length;
  }

  peers(): string[] {
    const addresses = new Set<string>();
    for (const peer of this.connections) {
      if (peer.isReady && peer.peerAddress) addresses.add(peer.peerAddress);
    }
    return [...addresses];
  }

  onMessage(handler: (message: WireMessage, from: string) => void): void {
    this.messageHandlers.push(handler);
  }

  onPeerReady(handler: (peer: string) => void): void {
    this.readyHandlers.push(handler);
  }

  describe(): string {
    const host = this.options.hostname ?? '127.0.0.1';
    return `tcp ${host}:${this.options.port} (${this.peerCount()} peer(s))`;
  }
}
