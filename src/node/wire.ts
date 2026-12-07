/**
 * Wire protocol definitions shared by the node, the transports and the tests.
 *
 * Keeping these in their own module avoids circular imports between the node, the
 * in-memory test network and the TCP transport.
 */

import type { BlockJSON } from '../block/block.ts';
import type { ConsensusMessage } from '../consensus/engine.ts';
import type { TxJSON } from '../tx/transaction.ts';

export type WireMessage =
  | { t: 'consensus'; message: ConsensusMessage }
  | { t: 'tx'; tx: TxJSON }
  | { t: 'status'; chainId: string; height: number; hash: string }
  | { t: 'sync-request'; chainId: string; fromHeight: number }
  | { t: 'block'; block: BlockJSON }
  | { t: 'ping'; nonce: number }
  | { t: 'pong'; nonce: number };

export interface Transport {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** True once at least one peer has completed the handshake. */
  isReady(): boolean;
  broadcast(message: WireMessage, exceptPeer?: string): void;
  send(peer: string, message: WireMessage): void;
  peerCount(): number;
  peers(): string[];
  onMessage(handler: (message: WireMessage, from: string) => void): void;
  onPeerReady(handler: (peer: string) => void): void;
  /** Local addresses this transport is listening on, for display purposes. */
  describe(): string;
}
