/**
 * QORVEX wallet UI.
 *
 * What happens where, so it is never a mystery:
 *  - Key generation and signing happen HERE, in your browser, via WebAssembly-free
 *    pure-TS implementations of the NIST standards (ML-DSA-65, SHA3-256).
 *  - The secret key is encrypted with your password (AES-256-GCM, key from PBKDF2)
 *    before it is written to localStorage. It is never sent to a node.
 *  - The node only ever receives an already-signed transaction.
 *
 * TEST COINS ONLY. This is a prototype, not a custody solution.
 */

import {
  MIN_FEE,
  createKeyPair,
  formatQvx,
  isAddress,
  keyPairFromSeed,
  parseQvx,
  signTransaction,
  toHex,
  txToJSON,
  verifyTransaction,
  type KeyPair,
  type Transaction,
} from './protocol.ts';
import {
  decryptSecretKey,
  deleteKeystore,
  encryptSecretKey,
  keystoreFile,
  listKeystores,
  saveKeystore,
  type EncryptedKeystore,
} from './keystore.ts';

const RPC_KEY = 'qorvex.wallet.rpc';
const DEFAULT_RPC = 'http://127.0.0.1:8545';

interface State {
  rpc: string;
  chainId: string;
  keystores: EncryptedKeystore[];
  unlocked: KeyPair | null;
  balance: bigint;
  nonce: number;
  history: HistoryEntry[];
  lastTx: Transaction | null;
  pollTimer: number | null;
}

interface HistoryEntry {
  height: number;
  hash: string;
  from: string;
  to: string;
  /** Already a decimal QVX string from the node (for example "1.25"), NOT base units. */
  amount: string;
  fee?: string;
  direction: 'in' | 'out';
}

const state: State = {
  rpc: (localStorage.getItem(RPC_KEY) || DEFAULT_RPC).replace(/\/$/, ''),
  chainId: 'unknown',
  keystores: listKeystores(),
  unlocked: null,
  balance: 0n,
  nonce: 0,
  history: [],
  lastTx: null,
  pollTimer: null,
};

/* --------------------------------------------------------------------- dom */

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing element #${id}`);
  return element as T;
};

function status(message: string, kind: 'ok' | 'warn' | 'error' = 'ok'): void {
  const box = $('status');
  box.hidden = false;
  box.className = `status ${kind}`;
  box.textContent = message;
}

function clearStatus(): void {
  $('status').hidden = true;
}

function show(id: string, visible: boolean): void {
  $(id).hidden = !visible;
}

async function api(path: string, options?: RequestInit): Promise<any> {
  const response = await fetch(state.rpc + path, {
    ...options,
    headers: { accept: 'application/json', ...(options?.body ? { 'content-type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => ({ error: `invalid JSON (HTTP ${response.status})` }));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function short(value: string, head = 12, tail = 8): string {
  return value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);
}

/* ----------------------------------------------------------------- connect */

async function connect(): Promise<void> {
  try {
    const statusBody = await api('/api/status');
    state.chainId = statusBody.chainId;
    $('chain-badge').textContent = `${statusBody.chainId} · height ${statusBody.height}`;
    $('chain-badge').className = 'badge ok';
    clearStatus();
    if (state.unlocked) await refreshAccount();
  } catch (error) {
    $('chain-badge').textContent = 'node offline';
    $('chain-badge').className = 'badge bad';
    status(
      `Cannot reach the node at ${state.rpc}. Start one with "bash scripts/testnet.sh start". (${(error as Error).message})`,
      'error',
    );
  }
}

/* ------------------------------------------------------------------ wallet */

function renderKeystorePicker(): void {
  const select = $<HTMLSelectElement>('unlock-address');
  state.keystores = listKeystores();
  select.innerHTML = state.keystores
    .map((entry) => `<option value="${escapeHtml(entry.address)}">${escapeHtml(short(entry.address, 16, 8))}</option>`)
    .join('');
  show('unlock-panel', state.keystores.length > 0);
  show('no-keystores', state.keystores.length === 0);
  $('keystore-count').textContent = String(state.keystores.length);
}

function renderWallet(): void {
  const wallet = state.unlocked;
  show('wallet-panel', wallet !== null);
  show('create-panel', wallet === null);
  show('unlock-panel', wallet === null && state.keystores.length > 0);
  show('no-keystores', wallet === null && state.keystores.length === 0);
  if (!wallet) return;

  $('wallet-address').textContent = wallet.address;
  $('wallet-scheme').textContent = 'ML-DSA-65 (NIST FIPS 204) · SHA3-256 addresses';
  $('wallet-balance').textContent = `${formatQvx(state.balance)} QVX`;
  $('wallet-nonce').textContent = String(state.nonce);
  $('wallet-keys').textContent = `public key ${wallet.publicKey.length / 2} bytes · signature ${3309} bytes`;
  renderHistory();
}

function renderHistory(): void {
  const body = $('history-body');
  if (!state.unlocked) {
    body.innerHTML = '';
    return;
  }
  if (state.history.length === 0) {
    body.innerHTML = '<tr><td colspan="4" class="muted">No transactions for this address yet.</td></tr>';
    return;
  }
  body.innerHTML = state.history
    .map(
      (entry) => `<tr>
        <td><span class="mono">${escapeHtml(short(entry.hash, 10, 6))}</span></td>
        <td><span class="badge ${entry.direction === 'in' ? 'ok' : ''}">${entry.direction === 'in' ? 'received' : 'sent'}</span></td>
        <td class="mono">${escapeHtml(short(entry.direction === 'in' ? entry.from : entry.to, 10, 6))}</td>
        <td class="num">${escapeHtml(String(entry.amount))}</td>
      </tr>`,
    )
    .join('');
}

async function refreshAccount(): Promise<void> {
  const wallet = state.unlocked;
  if (!wallet) return;
  try {
    const account = await api(`/api/account/${encodeURIComponent(wallet.address)}`);
    state.balance = BigInt(account.balance);
    state.nonce = Number(account.nextNonce);
    state.history = account.history as HistoryEntry[];
    renderWallet();
  } catch (error) {
    status(`Could not load the balance: ${(error as Error).message}`, 'warn');
  }
}

/* ------------------------------------------------------------------ actions */

async function handleCreate(): Promise<void> {
  const password = $<HTMLInputElement>('create-password').value;
  const confirm = $<HTMLInputElement>('create-password-confirm').value;
  if (password !== confirm) return status('The two passwords do not match.', 'error');
  if (password.length < 8) return status('Use a password with at least 8 characters.', 'error');

  try {
    $('create-button').setAttribute('disabled', 'true');
    const pair = createKeyPair();
    const keystore = await encryptSecretKey({
      password,
      address: pair.address,
      publicKey: pair.publicKey,
      secretKey: pair.secretKey,
    });
    saveKeystore(keystore);
    state.unlocked = pair;
    state.lastTx = null;
    renderKeystorePicker();
    renderWallet();
    $<HTMLInputElement>('create-password').value = '';
    $<HTMLInputElement>('create-password-confirm').value = '';
    status('Wallet created. The key is encrypted with your password and stored only in this browser.', 'ok');
    await connect();
    await refreshAccount();
  } catch (error) {
    status(`Could not create the wallet: ${(error as Error).message}`, 'error');
  } finally {
    $('create-button').removeAttribute('disabled');
  }
}

async function handleUnlock(): Promise<void> {
  const address = $<HTMLSelectElement>('unlock-address').value;
  const password = $<HTMLInputElement>('unlock-password').value;
  const keystore = state.keystores.find((entry) => entry.address === address);
  if (!keystore) return status('Select a wallet first.', 'error');
  try {
    const secretKey = await decryptSecretKey(keystore, password);
    state.unlocked = {
      seed: '',
      publicKey: keystore.publicKey,
      secretKey,
      address: keystore.address,
      createdAt: keystore.createdAt,
    };
    $<HTMLInputElement>('unlock-password').value = '';
    renderWallet();
    status('Wallet unlocked for this tab. It stays unlocked until you reload or lock it.', 'ok');
    await connect();
    await refreshAccount();
  } catch (error) {
    status((error as Error).message, 'error');
  }
}

function handleLock(): void {
  state.unlocked = null;
  state.lastTx = null;
  $('tx-result').hidden = true;
  renderWallet();
  status('Wallet locked. The secret key was dropped from memory.', 'ok');
}

async function handleSend(event: Event): Promise<void> {
  event.preventDefault();
  const wallet = state.unlocked;
  if (!wallet) return status('Unlock a wallet first.', 'error');
  if (state.chainId === 'unknown') await connect();

  try {
    const to = $<HTMLInputElement>('send-to').value.trim();
    if (!isAddress(to)) return status('Recipient must be a qvx1… address.', 'error');
    const amount = parseQvx($<HTMLInputElement>('send-amount').value);
    const feeText = $<HTMLInputElement>('send-fee').value.trim();
    const fee = feeText ? parseQvx(feeText) : MIN_FEE;
    if (fee < MIN_FEE) return status(`The minimum fee is ${formatQvx(MIN_FEE)} QVX.`, 'error');
    const memo = $<HTMLInputElement>('send-memo').value;

    // Always ask the node for the current nonce right before signing: a cached nonce
    // would produce a transaction the network rejects as a replay.
    const account = await api(`/api/account/${encodeURIComponent(wallet.address)}`);
    const nonce = Number(account.nextNonce);

    const tx = signTransaction(wallet, { chainId: state.chainId, nonce, to, amount, fee, memo });
    const localCheck = verifyTransaction(tx);
    if (!localCheck.ok) return status(`Local signature check failed: ${localCheck.error}`, 'error');

    state.lastTx = tx;
    $('tx-result').hidden = false;
    $('tx-result').innerHTML = `
      <div class="kv">
        <div class="k">Signed transaction</div><div class="v">${escapeHtml(tx.id)}</div>
        <div class="k">Local check</div><div class="v"><span class="badge ok">signature valid</span></div>
        <div class="k">Nonce</div><div class="v">${nonce}</div>
        <div class="k">Status</div><div class="v" id="tx-status"><span class="badge pending">broadcasting</span></div>
      </div>`;

    const result = await api('/api/tx', { method: 'POST', body: JSON.stringify({ tx: txToJSON(tx) }) });
    status(`Transaction accepted by the node (${String(result.status)}).`, 'ok');
    startPolling(tx.id);
    await refreshAccount();
  } catch (error) {
    status(`Send failed: ${(error as Error).message}`, 'error');
  }
}

function startPolling(id: string): void {
  if (state.pollTimer) window.clearTimeout(state.pollTimer);
  const tick = async (): Promise<void> => {
    try {
      const result = await api(`/api/tx/${encodeURIComponent(id)}`);
      const element = document.getElementById('tx-status');
      if (element) {
        element.innerHTML =
          result.status === 'finalised'
            ? `<span class="badge ok">finalised in block ${result.blockHeight}</span>`
            : '<span class="badge pending">pending in mempool</span>';
      }
      if (result.status !== 'finalised') state.pollTimer = window.setTimeout(tick, 2000);
      else await refreshAccount();
    } catch {
      state.pollTimer = window.setTimeout(tick, 4000);
    }
  };
  state.pollTimer = window.setTimeout(tick, 1200);
}

function downloadKeystore(): void {
  const wallet = state.unlocked;
  if (!wallet) return;
  const stored = listKeystores().find((entry) => entry.address === wallet.address);
  if (!stored) return status('No saved keystore for this wallet.', 'error');
  const blob = new Blob([keystoreFile(stored)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `qorvex-keystore-${wallet.address.slice(5, 13)}.json`;
  link.click();
  URL.revokeObjectURL(url);
  status('Encrypted keystore downloaded. It still needs your password.', 'ok');
}

async function importKeystore(file: File): Promise<void> {
  try {
    const text = await file.text();
    const parsed = JSON.parse(text) as EncryptedKeystore;
    if (parsed.version !== 1 || !parsed.address || !parsed.ciphertext || !parsed.salt) {
      throw new Error('this is not a QORVEX keystore file');
    }
    saveKeystore(parsed);
    renderKeystorePicker();
    status(`Keystore for ${short(parsed.address, 14, 8)} imported. Unlock it with its password.`, 'ok');
  } catch (error) {
    status(`Import failed: ${(error as Error).message}`, 'error');
  }
}

function forgetWallet(): void {
  const wallet = state.unlocked;
  if (!wallet) return;
  if (!confirm('Delete this encrypted keystore from this browser? Make sure you downloaded a backup first.')) return;
  deleteKeystore(wallet.address);
  state.unlocked = null;
  renderKeystorePicker();
  renderWallet();
  status('Encrypted keystore deleted from this browser.', 'ok');
}

/* --------------------------------------------------------------------- boot */

function wire(): void {
  $<HTMLInputElement>('rpc').value = state.rpc;
  $('rpc-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = $<HTMLInputElement>('rpc').value.trim().replace(/\/$/, '');
    if (!value) return;
    state.rpc = value;
    localStorage.setItem(RPC_KEY, value);
    void connect();
  });
  $('create-button').addEventListener('click', () => void handleCreate());
  $('unlock-button').addEventListener('click', () => void handleUnlock());
  $('lock-button').addEventListener('click', handleLock);
  $('refresh-button').addEventListener('click', () => void refreshAccount());
  $('download-button').addEventListener('click', downloadKeystore);
  $('forget-button').addEventListener('click', forgetWallet);
  $('send-form').addEventListener('submit', (event) => void handleSend(event));
  $('send-fee').value = formatQvx(MIN_FEE);
  for (const id of ['import-file', 'import-file-2']) {
    const input = document.getElementById(id) as HTMLInputElement | null;
    input?.addEventListener('change', (event) => {
      const element = event.target as HTMLInputElement;
      const file = element.files?.[0];
      if (file) void importKeystore(file);
      element.value = '';
    });
  }
  renderKeystorePicker();
  renderWallet();
  void connect();
}

document.addEventListener('DOMContentLoaded', wire);
