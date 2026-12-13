import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { scryptAsync } from "@noble/hashes/scrypt.js";
import base58check from "@vandeurenglenn/base58check";
import base32 from "@vandeurenglenn/base32";
import { assertPasswordLength } from "./password.js";
import {
  decodePqRecovery,
  encodePqRecovery,
} from "./pq-recovery.js";

export const PQ_NETWORK = "leofcoin:pq";
export const PQ_SCHEME = "ML-DSA-87:v1";
export const PQ_ADDRESS_PREFIX = "lfc-pq1:";
export const PQ_PUBLIC_KEY_BYTES = 2592;
export const PQ_SIGNATURE_BYTES = 4627;
export const PQ_PAYMENT_PREFIX = "LFC-PQ1:";
export const PQ_WALLET_PROFILE_FORMAT = "leofcoin:pq-wallet-profile";
export const PQ_WALLET_PROFILE_VERSION = 1;

const BACKUP_FORMAT = "leofcoin:pq-wallet";
const BACKUP_VERSION = 1;
const BACKUP_MAGIC = new TextEncoder().encode("LFPQ");
const BACKUP_ENVELOPE_VERSION = 2;
const BACKUP_SALT_LENGTH = 16;
const BACKUP_IV_LENGTH = 12;
const BACKUP_HEADER_LENGTH = BACKUP_MAGIC.length + 1;
const BACKUP_CIPHERTEXT_MIN_LENGTH = 16;
const BACKUP_MAX_ENCODED_LENGTH = 8192;
const ML_DSA_KEY_DERIVATION_DOMAIN = "leofcoin:ML-DSA-87:v1";
const LFR2_SEED_DERIVATION_DOMAIN = "leofcoin:pq-recovery:LFR2:v1";
const utf8 = new TextEncoder();
const paymentDomain = utf8.encode("leofcoin:pq-payment-address:v1\0");
const backupKdfOptions = {
  N: 2 ** 15,
  r: 8,
  p: 1,
  dkLen: 32,
  maxmem: 64 * 1024 * 1024,
};

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.length);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

async function importAesKey(
  keyBytes: Uint8Array,
  usage: KeyUsage[],
): Promise<CryptoKey> {
  const rawKey = toArrayBuffer(keyBytes);
  try {
    return await globalThis.crypto.subtle.importKey(
      "raw",
      rawKey,
      { name: "AES-GCM" },
      false,
      usage,
    );
  } finally {
    new Uint8Array(rawKey).fill(0);
  }
}

type WalletBackup = {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  network: typeof PQ_NETWORK;
  accountIndex: number;
  seed: Uint8Array;
};

export type PqWalletProfile = {
  format: typeof PQ_WALLET_PROFILE_FORMAT;
  version: typeof PQ_WALLET_PROFILE_VERSION;
  network: typeof PQ_NETWORK;
  scheme: typeof PQ_SCHEME;
  accountIndex: number;
  walletId: string;
  address: string;
  encryptedBackup: string;
};

function assertAccountIndex(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff)
    throw new RangeError("Account index must be uint32");
}

function assertBackupPassword(password: unknown): asserts password is string {
  assertPasswordLength(password, "Backup password");
}

function publicKeyAddress(publicKey: Uint8Array): string {
  if (publicKey.length !== PQ_PUBLIC_KEY_BYTES)
    throw new TypeError("Invalid ML-DSA-87 public key length");
  return PQ_ADDRESS_PREFIX + bytesToHex(publicKey);
}

export function encodePqPaymentAddress(publicKey: Uint8Array): string {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== PQ_PUBLIC_KEY_BYTES)
    throw new TypeError("Invalid ML-DSA-87 public key length");
  const checksum = sha256.create().update(paymentDomain).update(publicKey).digest();
  const payload = new Uint8Array(PQ_PUBLIC_KEY_BYTES + checksum.length);
  payload.set(publicKey);
  payload.set(checksum, PQ_PUBLIC_KEY_BYTES);
  return PQ_PAYMENT_PREFIX + base32.encode(payload);
}

export function decodePqPaymentAddress(address: string): Uint8Array {
  if (typeof address !== "string" || !address.startsWith(PQ_PAYMENT_PREFIX) ||
      address.length > PQ_PAYMENT_PREFIX.length + 4200 ||
      !/^[A-Z2-7]+$/.test(address.slice(PQ_PAYMENT_PREFIX.length)))
    throw new TypeError("Invalid PQ payment address");
  const encoded = address.slice(PQ_PAYMENT_PREFIX.length);
  const payload = base32.decode(encoded);
  if (payload.length !== PQ_PUBLIC_KEY_BYTES + 32 || base32.encode(payload) !== encoded)
    throw new TypeError("Invalid PQ payment address");
  const publicKey = payload.subarray(0, PQ_PUBLIC_KEY_BYTES);
  const checksum = sha256.create().update(paymentDomain).update(publicKey).digest();
  if (!checksum.every((byte, index) => byte === payload[PQ_PUBLIC_KEY_BYTES + index]))
    throw new TypeError("Invalid PQ payment address checksum");
  return publicKey.slice();
}

function chainContext(chainId: string): Uint8Array {
  if (typeof chainId !== "string" || !/^lfc:[0-9a-f]{64}$/.test(chainId))
    throw new TypeError("Invalid chain ID");
  return utf8.encode(`Leofcoin:${PQ_SCHEME}:${chainId}`);
}

function parseBackup(value: string): WalletBackup {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new TypeError("Invalid PQ wallet backup", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new TypeError("Invalid PQ wallet backup");

  const record = parsed as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(",") !==
      "accountIndex,format,network,seed,version" ||
    record.format !== BACKUP_FORMAT ||
    record.version !== BACKUP_VERSION ||
    record.network !== PQ_NETWORK ||
    typeof record.accountIndex !== "number" ||
    !Number.isSafeInteger(record.accountIndex) ||
    record.accountIndex < 0 ||
    record.accountIndex > 0xffffffff ||
    typeof record.seed !== "string" ||
    !/^[0-9a-f]{128}$/.test(record.seed)
  )
    throw new TypeError("Invalid PQ wallet backup");

  return { ...record, seed: hexToBytes(record.seed) } as WalletBackup;
}

function parsePqWalletProfile(value: unknown): PqWalletProfile {
  let parsed = value;
  if (typeof value === "string") {
    if (value.length > 16000)
      throw new TypeError("Invalid PQ wallet profile");
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      throw new TypeError("Invalid PQ wallet profile", { cause: error });
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new TypeError("Invalid PQ wallet profile");

  const record = parsed as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(",") !==
      "accountIndex,address,encryptedBackup,format,network,scheme,version,walletId" ||
    record.format !== PQ_WALLET_PROFILE_FORMAT ||
    record.version !== PQ_WALLET_PROFILE_VERSION ||
    record.network !== PQ_NETWORK ||
    record.scheme !== PQ_SCHEME ||
    typeof record.accountIndex !== "number" ||
    typeof record.walletId !== "string" ||
    typeof record.address !== "string" ||
    typeof record.encryptedBackup !== "string" ||
    record.encryptedBackup.length === 0 ||
    record.encryptedBackup.length > BACKUP_MAX_ENCODED_LENGTH
  )
    throw new TypeError("Invalid PQ wallet profile");

  assertAccountIndex(record.accountIndex);
  if (
    record.address.length !==
      PQ_ADDRESS_PREFIX.length + PQ_PUBLIC_KEY_BYTES * 2 ||
    !record.address.startsWith(PQ_ADDRESS_PREFIX) ||
    !/^[0-9a-f]+$/.test(record.address.slice(PQ_ADDRESS_PREFIX.length))
  )
    throw new TypeError("Invalid PQ wallet profile");

  const publicKey = hexToBytes(record.address.slice(PQ_ADDRESS_PREFIX.length));
  if (
    publicKey.length !== PQ_PUBLIC_KEY_BYTES ||
    record.walletId !== `lfc-pq-id-v1-${bytesToHex(sha256(publicKey))}`
  )
    throw new TypeError("Invalid PQ wallet profile identity");

  return {
    format: PQ_WALLET_PROFILE_FORMAT,
    version: PQ_WALLET_PROFILE_VERSION,
    network: PQ_NETWORK,
    scheme: PQ_SCHEME,
    accountIndex: record.accountIndex,
    walletId: record.walletId,
    address: record.address,
    encryptedBackup: record.encryptedBackup,
  };
}

async function encryptBackup(password: string, payload: string): Promise<string> {
  const passwordBytes = utf8.encode(password);
  let payloadBytes: Uint8Array | undefined;
  let keyBytes: Uint8Array | undefined;
  try {
    const salt = new Uint8Array(BACKUP_SALT_LENGTH);
    const iv = new Uint8Array(BACKUP_IV_LENGTH);
    globalThis.crypto.getRandomValues(salt);
    globalThis.crypto.getRandomValues(iv);
    const header = new Uint8Array(BACKUP_HEADER_LENGTH);
    header.set(BACKUP_MAGIC);
    header[BACKUP_MAGIC.length] = BACKUP_ENVELOPE_VERSION;
    payloadBytes = utf8.encode(payload);
    keyBytes = await scryptAsync(passwordBytes, salt, backupKdfOptions);
    const key = await importAesKey(keyBytes, ["encrypt"]);
    const plaintext = toArrayBuffer(payloadBytes);
    let encrypted: ArrayBuffer;
    try {
      encrypted = await globalThis.crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: toArrayBuffer(iv),
          additionalData: toArrayBuffer(header),
        },
        key,
        plaintext,
      );
    } finally {
      new Uint8Array(plaintext).fill(0);
    }
    const ciphertext = new Uint8Array(
      encrypted,
    );
    const envelope = new Uint8Array(
      header.length + salt.length + iv.length + ciphertext.length,
    );
    envelope.set(header);
    envelope.set(salt, header.length);
    envelope.set(iv, header.length + salt.length);
    envelope.set(ciphertext, header.length + salt.length + iv.length);
    ciphertext.fill(0);
    return base58check.encode(envelope);
  } finally {
    passwordBytes.fill(0);
    payloadBytes?.fill(0);
    keyBytes?.fill(0);
  }
}

async function decryptBackup(password: string, encoded: string): Promise<string> {
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > BACKUP_MAX_ENCODED_LENGTH)
    throw new TypeError("Invalid PQ wallet backup envelope");
  const { data } = await base58check.decode(encoded);
  const minimumLength =
    BACKUP_HEADER_LENGTH +
    BACKUP_SALT_LENGTH +
    BACKUP_IV_LENGTH +
    BACKUP_CIPHERTEXT_MIN_LENGTH;
  if (
    data.length < minimumLength ||
    !BACKUP_MAGIC.every((byte, index) => data[index] === byte) ||
    data[BACKUP_MAGIC.length] !== BACKUP_ENVELOPE_VERSION
  )
    throw new TypeError("Invalid PQ wallet backup envelope");

  const saltStart = BACKUP_HEADER_LENGTH;
  const ivStart = saltStart + BACKUP_SALT_LENGTH;
  const ciphertextStart = ivStart + BACKUP_IV_LENGTH;
  const header = data.slice(0, BACKUP_HEADER_LENGTH);
  const salt = data.slice(saltStart, ivStart);
  const iv = data.slice(ivStart, ciphertextStart);
  const ciphertext = data.slice(ciphertextStart);
  const passwordBytes = utf8.encode(password);
  let keyBytes: Uint8Array | undefined;
  let plaintext: Uint8Array | undefined;
  try {
    keyBytes = await scryptAsync(passwordBytes, salt, backupKdfOptions);
    const key = await importAesKey(keyBytes, ["decrypt"]);
    plaintext = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: toArrayBuffer(iv),
          additionalData: toArrayBuffer(header),
        },
        key,
        toArrayBuffer(ciphertext),
      ),
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
  } finally {
    passwordBytes.fill(0);
    keyBytes?.fill(0);
    plaintext?.fill(0);
  }
}

/** LFR2-backed ML-DSA-87 wallet for the experimental leofcoin:pq network. */
export default class PqWallet {
  readonly network = PQ_NETWORK;
  readonly scheme = PQ_SCHEME;
  #accountIndex: number;
  #seed: Uint8Array | undefined;
  #publicKey: Uint8Array | undefined;
  #secretKey: Uint8Array | undefined;
  #selectedAccount: string | undefined;
  #id: string | undefined;
  #chainId: string | undefined;
  #encrypted: string | undefined;
  #revision = 0;
  locked = false;

  constructor(accountIndex = 0) {
    assertAccountIndex(accountIndex);
    this.#accountIndex = accountIndex;
  }

  static fromSeed(seed: Uint8Array, accountIndex = 0): PqWallet {
    const wallet = new PqWallet(accountIndex);
    wallet.#installSeed(seed, accountIndex);
    return wallet;
  }

  get accountIndex(): number {
    return this.#accountIndex;
  }

  get selectedAccount(): string {
    if (!this.#selectedAccount) throw new Error("PQ wallet is not initialized");
    return this.#selectedAccount;
  }

  get id(): string {
    if (!this.#id) throw new Error("PQ wallet is not initialized");
    return this.#id;
  }

  get publicKey(): Uint8Array {
    if (!this.#publicKey) throw new Error("PQ wallet is not initialized");
    return this.#publicKey.slice();
  }

  get paymentAddress(): string {
    return encodePqPaymentAddress(this.publicKey);
  }

  get address(): Promise<string> {
    return Promise.resolve(this.selectedAccount);
  }

  get accounts(): Promise<Array<[string, string, string]>> {
    return Promise.resolve([
      ["PQ account", this.selectedAccount, this.selectedAccount],
    ]);
  }

  getAccounts(): Promise<Array<[string, string, string]>> {
    return this.accounts;
  }

  /** Node adapter: no backup, recovery, password or routing-key API on Peernet. */
  nodeIdentity(chainId: string) {
    this.bindChainId(chainId);
    const wallet = this;
    return Object.freeze({
      id: this.id,
      selectedAccount: this.selectedAccount,
      scheme: this.scheme,
      network: this.network,
      chainId,
      get accounts() { return wallet.accounts; },
      get address() { return wallet.address; },
      getAccounts: () => wallet.accounts,
      load: (password?: string, fresh = false) => wallet.load(password, fresh),
      selectAccount: (address: string) => wallet.selectAccount(address),
      bindChainId: (id: string) => wallet.bindChainId(id),
      sign: (digest: Uint8Array) => wallet.sign(digest),
      deriveBeaconStorageKey: () => wallet.deriveBeaconStorageKey(),
    });
  }

  async generate(): Promise<string> {
    this.#assertUnlocked();
    if (arguments.length !== 0)
      throw new TypeError("LFR2 recovery phrases do not use a passphrase");
    const entropy = new Uint8Array(32);
    let seed: Uint8Array | undefined;
    try {
      globalThis.crypto.getRandomValues(entropy);
      const phrase = encodePqRecovery(entropy, this.#accountIndex);
      seed = hkdf(
        sha512,
        entropy,
        utf8.encode(LFR2_SEED_DERIVATION_DOMAIN),
        utf8.encode(this.network),
        64,
      );
      this.#installSeed(seed, this.#accountIndex);
      return phrase;
    } finally {
      entropy.fill(0);
      seed?.fill(0);
    }
  }

  async recover(mnemonic: string): Promise<void> {
    this.#assertUnlocked();
    if (typeof mnemonic !== "string")
      throw new TypeError("Invalid wallet recovery phrase");
    if (arguments.length > 1)
      throw new TypeError("LFR2 recovery phrases do not use a passphrase");
    const recovery = decodePqRecovery(mnemonic);
    let seed: Uint8Array | undefined;
    try {
      seed = hkdf(
        sha512,
        recovery.entropy,
        utf8.encode(LFR2_SEED_DERIVATION_DOMAIN),
        utf8.encode(this.network),
        64,
      );
      this.#installSeed(seed, recovery.accountIndex);
    } finally {
      recovery.entropy.fill(0);
      seed?.fill(0);
    }
  }

  bindChainId(chainId: string): void {
    chainContext(chainId);
    if (this.#chainId && this.#chainId !== chainId)
      throw new Error("PQ wallet is already bound to another chain");
    if (!this.#chainId) {
      this.#chainId = chainId;
      this.#revision++;
    }
  }

  get chainId(): string | undefined {
    return this.#chainId;
  }

  async selectAccount(address: string): Promise<void> {
    if (address !== this.selectedAccount)
      throw new Error("Unknown PQ account; recover its explicit account index");
  }

  async load(password?: string, fresh = false): Promise<void> {
    if (fresh)
      throw new Error("PQ wallets must be explicitly generated or recovered");
    if (this.locked) {
      if (password === undefined || !this.#encrypted)
        throw new Error("PQ wallet is locked");
      await this.unlock(password);
    }
    this.#assertLive();
  }

  async sign(digest: Uint8Array): Promise<Uint8Array> {
    this.#assertLive();
    if (!(digest instanceof Uint8Array) || digest.length !== 32)
      throw new TypeError("PQ signing requires a 32-byte digest");
    if (!this.#chainId) throw new Error("PQ wallet requires a validated chain binding");
    const secretKey = this.#secretKey;
    if (!secretKey) throw new Error("PQ wallet has no live private key");
    return ml_dsa87.sign(digest, secretKey, {
      context: chainContext(this.#chainId),
    });
  }

  deriveRoutingStorageKey(): Uint8Array {
    this.#assertLive();
    if (!this.#secretKey || !this.#chainId)
      throw new Error("PQ routing storage requires a live, chain-bound wallet");
    return hkdf(
      sha512,
      this.#secretKey,
      utf8.encode("leofcoin:pq-routing-storage-key:v1"),
      utf8.encode(`${this.network}\0${this.#chainId}\0${this.selectedAccount}`),
      32,
    );
  }

  deriveBeaconStorageKey(): Uint8Array {
    this.#assertLive();
    if (!this.#secretKey || !this.#chainId)
      throw new Error("PQ wallet requires a live key and validated chain binding");
    return hkdf(
      sha512,
      this.#secretKey,
      utf8.encode("leofcoin:pq-beacon-storage-key:v1"),
      utf8.encode(`${this.network}\0${this.#chainId}\0${this.selectedAccount}`),
      32,
    );
  }

  async verify(signature: Uint8Array, digest: Uint8Array): Promise<boolean> {
    if (!(signature instanceof Uint8Array) || signature.length !== PQ_SIGNATURE_BYTES)
      throw new TypeError("Invalid ML-DSA-87 signature length");
    if (!(digest instanceof Uint8Array) || digest.length !== 32)
      throw new TypeError("PQ verification requires a 32-byte digest");
    if (!this.#publicKey) throw new Error("PQ wallet is not initialized");
    if (!this.#chainId)
      throw new Error("PQ wallet requires a validated chain binding");
    return ml_dsa87.verify(signature, digest, this.#publicKey, {
      context: chainContext(this.#chainId),
    });
  }

  async export(password: string): Promise<string> {
    assertBackupPassword(password);
    this.#assertLive();
    if (!this.#seed) throw new Error("PQ wallet seed is unavailable");
    const payload = JSON.stringify({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      network: this.network,
      accountIndex: this.#accountIndex,
      seed: bytesToHex(this.#seed),
    });
    return encryptBackup(password, payload);
  }

  async exportProfile(password: string): Promise<PqWalletProfile> {
    return {
      format: PQ_WALLET_PROFILE_FORMAT,
      version: PQ_WALLET_PROFILE_VERSION,
      network: this.network,
      scheme: this.scheme,
      accountIndex: this.#accountIndex,
      walletId: this.id,
      address: this.selectedAccount,
      encryptedBackup: await this.export(password),
    };
  }

  async import(password: string, encrypted: string): Promise<void> {
    assertBackupPassword(password);
    this.#assertUnlocked();
    await this.#restore(password, encrypted);
  }

  async importProfile(password: string, value: unknown): Promise<void> {
    assertBackupPassword(password);
    this.#assertUnlocked();
    const profile = parsePqWalletProfile(value);
    const revision = this.#revision;
    const candidate = new PqWallet(profile.accountIndex);
    try {
      await candidate.import(password, profile.encryptedBackup);
      if (
        candidate.accountIndex !== profile.accountIndex ||
        candidate.id !== profile.walletId ||
        candidate.selectedAccount !== profile.address
      )
        throw new TypeError("Encrypted PQ wallet backup does not match its profile");
      this.#assertRevision(revision);
      this.#adopt(candidate);
    } finally {
      candidate.destroy();
    }
  }

  async lock(password: string): Promise<void> {
    assertBackupPassword(password);
    if (this.locked) return;
    const revision = this.#revision;
    const encrypted = await this.export(password);
    this.#assertRevision(revision);
    this.#encrypted = encrypted;
    this.#clearPrivateMaterial();
    this.locked = true;
    this.#revision++;
  }

  async unlock(password: string): Promise<void> {
    assertBackupPassword(password);
    if (!this.locked || !this.#encrypted)
      throw new Error("PQ wallet is not locked");
    await this.#restore(password, this.#encrypted);
  }

  destroy(): void {
    this.#revision++;
    this.#clearPrivateMaterial();
    this.#publicKey = undefined;
    this.#selectedAccount = undefined;
    this.#id = undefined;
    this.#chainId = undefined;
    this.#encrypted = undefined;
    this.locked = true;
  }

  #installSeed(seed: Uint8Array, accountIndex: number): void {
    if (!(seed instanceof Uint8Array) || seed.length !== 64)
      throw new TypeError("A 64-byte wallet seed is required");
    assertAccountIndex(accountIndex);

    const salt = utf8.encode(ML_DSA_KEY_DERIVATION_DOMAIN);
    const info = utf8.encode(`${this.network}\0${accountIndex}`);
    const derived = hkdf(sha512, seed, salt, info, 32);
    const seedCopy = Uint8Array.from(seed);
    let generatedSecret: Uint8Array | undefined;
    try {
      const { publicKey, secretKey } = ml_dsa87.keygen(derived);
      generatedSecret = secretKey;
      const selectedAccount = publicKeyAddress(publicKey);
      const id = `lfc-pq-id-v1-${bytesToHex(sha256(publicKey))}`;
      this.#clearPrivateMaterial();
      this.#seed = seedCopy;
      this.#publicKey = publicKey;
      this.#secretKey = secretKey;
      this.#selectedAccount = selectedAccount;
      this.#id = id;
      this.#accountIndex = accountIndex;
      this.#revision++;
      generatedSecret = undefined;
    } catch (error) {
      seedCopy.fill(0);
      generatedSecret?.fill(0);
      throw error;
    } finally {
      derived.fill(0);
    }
  }

  #adopt(candidate: PqWallet): void {
    this.#clearPrivateMaterial();
    this.#seed = candidate.#seed;
    candidate.#seed = undefined;
    this.#publicKey = candidate.#publicKey;
    candidate.#publicKey = undefined;
    this.#secretKey = candidate.#secretKey;
    candidate.#secretKey = undefined;
    this.#selectedAccount = candidate.#selectedAccount;
    candidate.#selectedAccount = undefined;
    this.#id = candidate.#id;
    candidate.#id = undefined;
    this.#accountIndex = candidate.#accountIndex;
    this.#chainId = undefined;
    this.#encrypted = candidate.#encrypted;
    candidate.#encrypted = undefined;
    this.locked = false;
    this.#revision++;
  }

  async #restore(password: string, encrypted: string): Promise<void> {
    const revision = this.#revision;
    const payload = await decryptBackup(password, encrypted);
    const backup = parseBackup(payload);
    try {
      this.#assertRevision(revision);
      this.#installSeed(backup.seed, backup.accountIndex);
      this.#encrypted = encrypted;
      this.locked = false;
    } finally {
      backup.seed.fill(0);
    }
  }

  #clearPrivateMaterial(): void {
    this.#seed?.fill(0);
    this.#secretKey?.fill(0);
    this.#seed = undefined;
    this.#secretKey = undefined;
  }

  #assertLive(): void {
    if (this.locked || !this.#seed || !this.#secretKey)
      throw new Error("PQ wallet has no live private key");
  }

  #assertUnlocked(): void {
    if (this.locked) throw new Error("Wallet is locked");
  }

  #assertRevision(revision: number): void {
    if (this.#revision !== revision)
      throw new Error("PQ wallet changed while the operation was in progress");
  }
}
