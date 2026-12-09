import { sha256 } from "@noble/hashes/sha2.js";
import { wordlist } from "@scure/bip39/wordlists/english.js";

export const PQ_RECOVERY_FORMAT = "LFR2";

const RECOVERY_VERSION = 2;
const ACCOUNT_INDEX_OFFSET = 1;
const ENTROPY_OFFSET = 5;
const CHECKSUM_OFFSET = 37;
const PAYLOAD_LENGTH = 41;
const WORD_COUNT = 30;
const WORD_BITS = 11;
const CHECKSUM_DOMAIN = new TextEncoder().encode("leofcoin:LFR2:checksum:v1");
const wordIndexes = new Map(wordlist.map((word, index) => [word, index]));

export type PqRecoveryData = {
  accountIndex: number;
  entropy: Uint8Array;
};

function assertAccountIndex(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff)
    throw new RangeError("Account index must be uint32");
}

function checksum(payload: Uint8Array): Uint8Array {
  const input = new Uint8Array(CHECKSUM_DOMAIN.length + CHECKSUM_OFFSET);
  input.set(CHECKSUM_DOMAIN);
  input.set(payload.subarray(0, CHECKSUM_OFFSET), CHECKSUM_DOMAIN.length);
  return sha256(input).subarray(0, 4);
}

function wordsFromPayload(payload: Uint8Array): string {
  const words: string[] = [];
  for (let wordIndex = 0; wordIndex < WORD_COUNT; wordIndex++) {
    let value = 0;
    for (let bitOffset = 0; bitOffset < WORD_BITS; bitOffset++) {
      const bitIndex = wordIndex * WORD_BITS + bitOffset;
      value <<= 1;
      if (bitIndex < PAYLOAD_LENGTH * 8) {
        value |=
          (payload[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
      }
    }
    words.push(wordlist[value]);
  }
  return words.join(" ");
}

export function encodePqRecovery(
  entropy: Uint8Array,
  accountIndex: number,
): string {
  if (!(entropy instanceof Uint8Array) || entropy.length !== 32)
    throw new TypeError("LFR2 requires 32 bytes of entropy");
  assertAccountIndex(accountIndex);

  const payload = new Uint8Array(PAYLOAD_LENGTH);
  payload[0] = RECOVERY_VERSION;
  new DataView(payload.buffer).setUint32(
    ACCOUNT_INDEX_OFFSET,
    accountIndex,
    false,
  );
  payload.set(entropy, ENTROPY_OFFSET);
  payload.set(checksum(payload), CHECKSUM_OFFSET);
  return wordsFromPayload(payload);
}

export function decodePqRecovery(phrase: string): PqRecoveryData {
  if (typeof phrase !== "string" || phrase.length > 4096)
    throw new TypeError("Invalid LFR2 recovery phrase");

  const words = phrase.normalize("NFKD").trim().toLowerCase().split(/\s+/);
  if (words.length !== WORD_COUNT)
    throw new TypeError("Invalid LFR2 recovery phrase length");

  const packed = new Uint8Array(Math.ceil(WORD_COUNT * WORD_BITS / 8));
  for (let wordIndex = 0; wordIndex < words.length; wordIndex++) {
    const value = wordIndexes.get(words[wordIndex]);
    if (value === undefined)
      throw new TypeError("Invalid word in LFR2 recovery phrase");
    for (let bitOffset = 0; bitOffset < WORD_BITS; bitOffset++) {
      const bitIndex = wordIndex * WORD_BITS + bitOffset;
      if (((value >>> (WORD_BITS - bitOffset - 1)) & 1) !== 0)
        packed[bitIndex >>> 3] |= 1 << (7 - (bitIndex & 7));
    }
  }

  if ((packed[PAYLOAD_LENGTH] & 0b11000000) !== 0)
    throw new TypeError("Invalid LFR2 recovery phrase padding");

  const payload = packed.subarray(0, PAYLOAD_LENGTH);
  if (payload[0] !== RECOVERY_VERSION)
    throw new TypeError("Unsupported LFR2 recovery phrase version");

  const expectedChecksum = checksum(payload);
  let checksumDifference = 0;
  for (let index = 0; index < expectedChecksum.length; index++)
    checksumDifference |= expectedChecksum[index] ^ payload[CHECKSUM_OFFSET + index];
  if (checksumDifference !== 0)
    throw new TypeError("Invalid LFR2 recovery phrase checksum");

  return {
    accountIndex: new DataView(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    ).getUint32(ACCOUNT_INDEX_OFFSET, false),
    entropy: payload.slice(ENTROPY_OFFSET, CHECKSUM_OFFSET),
  };
}
