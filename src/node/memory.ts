/**
 * In-memory transport for tests and single-process demos.
 *
 * Messages are JSON round-tripped before delivery, so a payload that cannot survive
 * the network cannot survive this transport either. That catches "works in tests,
 * breaks between real nodes" serialisation bugs early.
 */

import type { Transport, WireMessage } from './wire.ts';

interface Subscriber {
  name: string;
  transport: MemoryTransport;
}

export class MemoryNetwork {
  private readonly subscribers: Subscriber[] = [];
  private readonly queue: { from: string; to: string; payload: string }[] = [];
  private scheduled = false;
  /** Drop every Nth message to simulate a lossy link (0 disables). */
  dropEvery = 0;
  private delivered = 0;

  register(transport: MemoryTransport): void {
    this.subscribers.push({ name: transport.name, transport });
    for (const other of this.subscribers) {
      if (other.name === transport.name) continue;
      transport.addPeer(other.name);
      other.transport.addPeer(transport.name);
    }
  }

  enqueue(from: string, to: string, payload: string): void {
    this.queue.push({ from, to, payload });
    this.flushSoon();
  }

  private flushSoon(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      let guard = 0;
      while (this.queue.length > 0 && guard < 100_000) {
        guard += 1;
        const item = this.queue.shift();
        if (!item) break;
        this.delivered += 1;
        if (this.dropEvery > 0 && this.delivered % this.dropEvery === 0) continue;
        const target = this.subscribers.find((s) => s.name === item.to);
        if (!target) continue;
        target.transport.deliver(item.payload, item.from);
        if (this.scheduled) break; // new messages were queued during delivery; next microtask handles them
      }
    });
  }

  get stats(): { delivered: number; queued: number } {
    return { delivered: this.delivered, queued: this.queue.length };
  }
}

export class MemoryTransport implements Transport {
  private readonly handlers: ((message: WireMessage, from: string) => void)[] = [];
  private readonly readyHandlers: ((peer: string) => void)[] = [];
  private readonly peerSet = new Set<string>();
  private started = false;

  constructor(
    readonly name: string,
    private readonly network: MemoryNetwork,
  ) {}

  addPeer(name: string): void {
    if (this.peerSet.has(name)) return;
    this.peerSet.add(name);
    if (this.started) queueMicrotask(() => this.announce(name));
  }

  private announce(name: string): void {
    if (!this.started) return;
    for (const handler of this.readyHandlers) handler(name);
  }

  async start(): Promise<void> {
    this.started = true;
    this.network.register(this);
    for (const peer of this.peerSet) this.announce(peer);
  }

  async stop(): Promise<void> {
    this.started = false;
  }

  isReady(): boolean {
    return this.peerSet.size > 0;
  }

  broadcast(message: WireMessage, exceptPeer?: string): void {
    const payload = JSON.stringify(message);
    for (const peer of this.peerSet) {
      if (peer === exceptPeer) continue;
      this.network.enqueue(this.name, peer, payload);
    }
  }

  send(peer: string, message: WireMessage): void {
    if (!this.peerSet.has(peer)) return;
    this.network.enqueue(this.name, peer, JSON.stringify(message));
  }

  peerCount(): number {
    return this.peerSet.size;
  }

  peers(): string[] {
    return [...this.peerSet];
  }

  onMessage(handler: (message: WireMessage, from: string) => void): void {
    this.handlers.push(handler);
  }

  onPeerReady(handler: (peer: string) => void): void {
    this.readyHandlers.push(handler);
  }

  deliver(payload: string, from: string): void {
    const message = JSON.parse(payload) as WireMessage;
    for (const handler of this.handlers) handler(message, from);
  }

  describe(): string {
    return `memory(${this.name}, ${this.peerSet.size} peer(s))`;
  }
}
