import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  default as MultiWallet,
  PqWallet,
  PQ_NETWORK,
  PQ_RECOVERY_FORMAT,
  PQ_SCHEME,
  encodePqPaymentAddress,
  decodePqPaymentAddress,
} from "../exports/index.js";

const utf8 = new TextEncoder();
const chainId = `lfc:${"12".repeat(32)}`;
const otherChainId = `lfc:${"34".repeat(32)}`;

test("the default MultiWallet is PQ-only and supports chain-bound verification", async () => {
  const wallet = new MultiWallet(PQ_NETWORK, 4);
  const recoveryPhrase = await wallet.generate();
  assert.equal(recoveryPhrase.split(" ").length, 30);
  assert.throws(() => new MultiWallet("leofcoin"), /Unsupported quantum-resistant network/);

  wallet.bindChainId(chainId);
  const digest = randomBytes(32);
  const signature = await wallet.sign(digest);
  assert.equal(await wallet.verify(signature, digest), true);
  assert.equal(
    await wallet.verify(signature, new Uint8Array(32).fill(1)),
    false,
  );
  await assert.rejects(
    wallet.verify(new Uint8Array(1), digest),
    /signature length/,
  );
  wallet.destroy();
  digest.fill(0);
});
test("PQ wallet derives the same account keys and identifiers as the chain scheme", () => {
  const seed = randomBytes(64);
  const original = Uint8Array.from(seed);
  const accountIndex = 7;
  const wallet = PqWallet.fromSeed(seed, accountIndex);
  const derived = hkdf(
    sha512,
    seed,
    utf8.encode(`leofcoin:${PQ_SCHEME}`),
    utf8.encode(`${PQ_NETWORK}\0${accountIndex}`),
    32,
  );
  const expected = ml_dsa87.keygen(derived);

  try {
    assert.deepEqual(Uint8Array.from(seed), original);
    assert.equal(wallet.accountIndex, accountIndex);
    assert.equal(
      wallet.selectedAccount,
      `lfc-pq1:${bytesToHex(expected.publicKey)}`,
    );
    assert.equal(
      wallet.id,
      `lfc-pq-id-v1-${bytesToHex(sha256(expected.publicKey))}`,
    );
    assert.throws(() => new PqWallet(-1), /uint32/);
    assert.throws(() => PqWallet.fromSeed(seed.subarray(1)), /64-byte/);
  } finally {
    wallet.destroy();
    expected.secretKey.fill(0);
    derived.fill(0);
    seed.fill(0);
    original.fill(0);
  }
});
test("Buffer seeds are copied and remain independent of wallet destruction and backup", async () => {
  const password = "buffer seed backup password";
  const seed = randomBytes(64);
  const original = Uint8Array.from(seed);
  const wallet = PqWallet.fromSeed(seed);
  const restored = new PqWallet();
  try {
    const address = wallet.selectedAccount;
    seed.fill(0);
    await restored.import(password, await wallet.export(password));
    assert.equal(restored.selectedAccount, address);

    const input = Buffer.from(original);
    const other = PqWallet.fromSeed(input);
    other.destroy();
    assert.deepEqual(Uint8Array.from(input), original);
    input.fill(0);
  } finally {
    wallet.destroy();
    restored.destroy();
    original.fill(0);
  }
});

test("PQ payment addresses detect mistakes and preserve the public key", () => {
  const wallet = PqWallet.fromSeed(new Uint8Array(64).fill(42));
  try {
    const address = wallet.paymentAddress;
    assert.equal(
      createHash("sha256").update(address).digest("hex"),
      "c67409d10cc2153dce17f952dba84a33b4987c1caa88f3433cbdcbe05359d4f7",
    );
    assert.equal(address, encodePqPaymentAddress(wallet.publicKey));
    assert.deepEqual(decodePqPaymentAddress(address), wallet.publicKey);
    for (const index of [10, Math.floor(address.length / 2), address.length - 1]) {
      const changed = address.slice(0, index) +
        (address[index] === "A" ? "B" : "A") + address.slice(index + 1);
      assert.throws(() => decodePqPaymentAddress(changed), /PQ payment address/);
    }
    for (const invalid of [address.toLowerCase(), address.slice(0, -1), address + "A", wallet.selectedAccount])
      assert.throws(() => decodePqPaymentAddress(invalid), /PQ payment address/);
    assert.throws(() => encodePqPaymentAddress(new Uint8Array(1)), /public key length/);
  } finally { wallet.destroy(); }
});

test("PQ beacon storage keys recover from the wallet and are bound to account and chain", () => {
  const seed = new Uint8Array(64).fill(42);
  const a = PqWallet.fromSeed(seed), recovered = PqWallet.fromSeed(seed);
  const otherAccount = PqWallet.fromSeed(seed, 1), otherChain = PqWallet.fromSeed(seed);
  const keys = [];
  try {
    assert.throws(() => a.deriveBeaconStorageKey(), /validated chain binding/);
    a.bindChainId(chainId);
    recovered.bindChainId(chainId);
    otherAccount.bindChainId(chainId);
    otherChain.bindChainId(otherChainId);
    for (const wallet of [a, recovered, otherAccount, otherChain])
      keys.push(wallet.deriveBeaconStorageKey());
    assert.equal(keys[0].length, 32);
    assert.equal(
      createHash("sha256").update(keys[0]).digest("hex"),
      "6dca44c10de2932eea50ba6f712c2aed7b8012c549152d0c2334bfa08436232a",
    );
    assert.deepEqual(keys[0], keys[1]);
    assert.notDeepEqual(keys[0], keys[2]);
    assert.notDeepEqual(keys[0], keys[3]);
    a.destroy();
    assert.throws(() => a.deriveBeaconStorageKey(), /locked|live/);
  } finally {
    for (const key of keys) key.fill(0);
    for (const wallet of [a, recovered, otherAccount, otherChain]) wallet.destroy();
    seed.fill(0);
  }
});

test("PQ wallet uses LFR2 recovery and chain-bound ML-DSA signatures", async () => {
  const wallet = new PqWallet(3);
  const phrase = await wallet.generate();
  assert.equal(PQ_RECOVERY_FORMAT, "LFR2");
  assert.equal(phrase.split(" ").length, 30);
  assert.equal(validateMnemonic(phrase, wordlist), false);
  await assert.rejects(wallet.generate("unexpected"), /do not use a passphrase/);

  const recovered = new PqWallet(99);
  try {
    await recovered.recover(`  ${phrase.toUpperCase().replaceAll(" ", "   ")}  \n`);
    assert.equal(recovered.accountIndex, 3);
    assert.equal(recovered.selectedAccount, wallet.selectedAccount);
    const originalAccount = recovered.selectedAccount;

    await assert.rejects(
      recovered.recover(phrase, "unexpected"),
      /do not use a passphrase/,
    );
    const corruptedWords = phrase.split(" ");
    const replacement =
      wordlist[(wordlist.indexOf(corruptedWords[0]) + 1) % wordlist.length];
    corruptedWords[0] = replacement;
    await assert.rejects(
      recovered.recover(corruptedWords.join(" ")),
      /Invalid LFR2|Unsupported LFR2/,
    );
    await assert.rejects(
      recovered.recover(phrase.split(" ").slice(1).join(" ")),
      /Invalid LFR2 recovery phrase length/,
    );
    await assert.rejects(recovered.recover(" ".repeat(4097)), /Invalid LFR2 recovery phrase/);
    await assert.rejects(
      recovered.recover(
        "abandon ".repeat(23) + "art",
      ),
      /Invalid LFR2 recovery phrase length/,
    );
    await assert.rejects(
      recovered.recover("abandon ".repeat(23) + "art", "old passphrase"),
      /do not use a passphrase/,
    );
    assert.equal(recovered.accountIndex, 3);
    assert.equal(recovered.selectedAccount, originalAccount);
    recovered.bindChainId(chainId);
    const digest = randomBytes(32);
    const signature = await recovered.sign(digest);
    assert.equal(
      ml_dsa87.verify(signature, digest, recovered.publicKey, {
        context: utf8.encode(`Leofcoin:${PQ_SCHEME}:${chainId}`),
      }),
      true,
    );
    assert.equal(
      ml_dsa87.verify(signature, digest, recovered.publicKey, {
        context: utf8.encode(`Leofcoin:${PQ_SCHEME}:${otherChainId}`),
      }),
      false,
    );
    digest.fill(0);
    await assert.rejects(recovered.sign(new Uint8Array(31)), /32-byte/);
    assert.throws(() => recovered.bindChainId(otherChainId), /another chain/);
  } finally {
    wallet.destroy();
    recovered.destroy();
  }
});

test("encrypted PQ backups round-trip account indices and locking clears signing access", async () => {
  const wallet = new PqWallet(11);
  await wallet.generate();
  const account = wallet.selectedAccount;
  await assert.rejects(wallet.export("short"), /at least 12/);
  await assert.rejects(wallet.export(undefined), /at least 12/);
  await assert.rejects(wallet.lock("short"), /at least 12/);
  assert.equal(wallet.locked, false);
  const backup = await wallet.export("correct horse battery staple");
  const restored = new PqWallet();
  try {
    await restored.import("correct horse battery staple", backup);
    assert.equal(restored.accountIndex, 11);
    assert.equal(restored.selectedAccount, account);
    await assert.rejects(
      restored.import("incorrect but sufficiently long", backup),
    );
    await assert.rejects(restored.import("short", backup), /at least 12/);
    await assert.rejects(restored.import("correct horse battery staple", "1".repeat(8193)), /backup envelope/);
    assert.equal(restored.selectedAccount, account);
    restored.bindChainId(chainId);
    const beaconKey = restored.deriveBeaconStorageKey();
    await restored.lock("correct horse battery staple");
    assert.equal(restored.selectedAccount, account);
    await assert.rejects(restored.sign(new Uint8Array(32)), /live private key/);
    assert.throws(() => restored.deriveBeaconStorageKey(), /live private key/);
    await assert.rejects(restored.unlock("short"), /at least 12/);
    await assert.rejects(restored.unlock("incorrect but sufficiently long"));
    assert.equal(restored.locked, true);
    await assert.rejects(restored.sign(new Uint8Array(32)), /live private key/);
    await restored.load("correct horse battery staple");
    assert.equal(restored.locked, false);
    assert.equal(restored.selectedAccount, account);
    const recoveredBeaconKey = restored.deriveBeaconStorageKey();
    assert.deepEqual(recoveredBeaconKey, beaconKey);
    beaconKey.fill(0);
    recoveredBeaconKey.fill(0);
    assert.equal((await restored.generate()).split(" ").length, 30);
    await assert.rejects(
      restored.generate("unexpected"),
      /do not use a passphrase/,
    );
    await assert.rejects(restored.load(undefined, true), /explicitly generated/);
  } finally {
    wallet.destroy();
    restored.destroy();
  }
});

test("pending backup operations cannot overwrite or revive a changed wallet", async () => {
  const password = "concurrent backup password";
  const source = new PqWallet();
  const target = new PqWallet();
  try {
    await source.generate();
    const backup = await source.export(password);
    const profile = await source.exportProfile(password);

    await target.generate();
    const locking = target.lock(password);
    await target.generate();
    const replacement = target.selectedAccount;
    await assert.rejects(locking, /wallet changed/);
    assert.equal(target.locked, false);
    assert.equal(target.selectedAccount, replacement);

    const importing = target.import(password, backup);
    target.destroy();
    await assert.rejects(importing, /wallet changed/);
    assert.equal(target.locked, true);
    await assert.rejects(target.sign(new Uint8Array(32)), /live private key/);

    const profileTarget = new PqWallet();
    const importingProfile = profileTarget.importProfile(password, profile);
    profileTarget.destroy();
    await assert.rejects(importingProfile, /wallet changed/);
    assert.equal(profileTarget.locked, true);
    assert.throws(() => profileTarget.selectedAccount, /not initialized/);

    const bindingTarget = new PqWallet();
    const bindingImport = bindingTarget.importProfile(password, profile);
    bindingTarget.bindChainId(chainId);
    await assert.rejects(bindingImport, /wallet changed/);
    assert.equal(bindingTarget.chainId, chainId);
    assert.throws(() => bindingTarget.selectedAccount, /not initialized/);
    bindingTarget.destroy();

    await source.lock(password);
    const unlocking = source.unlock(password);
    source.destroy();
    await assert.rejects(unlocking, /wallet changed/);
    assert.equal(source.locked, true);
    assert.throws(() => source.selectedAccount, /not initialized/);
  } finally {
    source.destroy();
    target.destroy();
  }
});

test("PQ wallet profiles bind an encrypted backup to its public identity", async () => {
  const password = "profile backup password";
  const source = new PqWallet(8);
  const other = new PqWallet(2);
  const restored = new PqWallet();
  const unchangedSeed = randomBytes(64);
  const unchanged = PqWallet.fromSeed(unchangedSeed, 2);
  unchangedSeed.fill(0);
  try {
    await source.generate();
    await other.generate();
    const profile = await source.exportProfile(password);
    assert.deepEqual(
      Object.keys(profile).sort(),
      [
        "accountIndex",
        "address",
        "encryptedBackup",
        "format",
        "network",
        "scheme",
        "version",
        "walletId",
      ],
    );
    assert.equal(profile.walletId, source.id);
    assert.equal(profile.address, source.selectedAccount);
    assert.equal(profile.accountIndex, 8);
    assert.equal(JSON.stringify(profile).includes(password), false);

    await restored.importProfile(password, JSON.stringify(profile));
    assert.equal(restored.id, source.id);
    assert.equal(restored.selectedAccount, source.selectedAccount);
    assert.equal(restored.accountIndex, source.accountIndex);

    const originalIdentity = unchanged.id;
    const originalAddress = unchanged.selectedAccount;
    await assert.rejects(
      unchanged.importProfile("wrong profile backup password", profile),
    );
    assert.equal(unchanged.id, originalIdentity);
    assert.equal(unchanged.selectedAccount, originalAddress);

    const otherProfile = await other.exportProfile(password);
    await assert.rejects(
      unchanged.importProfile(password, {
        ...profile,
        accountIndex: otherProfile.accountIndex,
        walletId: otherProfile.walletId,
        address: otherProfile.address,
      }),
      /does not match its profile/,
    );
    assert.equal(unchanged.id, originalIdentity);
    assert.equal(unchanged.selectedAccount, originalAddress);
  } finally {
    source.destroy();
    other.destroy();
    restored.destroy();
    unchanged.destroy();
  }
});
