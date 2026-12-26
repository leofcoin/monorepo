const MAX_KNOWN_BLOCKS_HINT = 100_000
const MAX_WANTLIST_SIZE = 1000

/** The current wire handler advertises { blocks }; retain compatibility with
 * peers that returned the bare array. Neither form proves block validity. */
export function decodeKnownBlockHints(value: unknown): { blocks: string[] } | null {
  const blocks = Array.isArray(value) ? value : value && typeof value === 'object' && Object.hasOwn(value, 'blocks')
    ? (value as { blocks: unknown }).blocks : undefined
  if (!Array.isArray(blocks) || blocks.length > MAX_KNOWN_BLOCKS_HINT ||
      blocks.some(hash => typeof hash !== 'string' || !hash.length || hash.length > 512 || hash.trim() !== hash)) return null
  return { blocks }
}

/** Hints are optional and bounded; duplicates and locally known content must
 * not consume the available slots before other distinct hashes are seen. */
export function appendKnownBlockHints(wantList: string[], knownBlocks: readonly string[], blocks: readonly string[]) {
  const seen = new Set([...knownBlocks, ...wantList, '0x0'])
  for (const hash of blocks) {
    if (wantList.length >= MAX_WANTLIST_SIZE) break
    if (seen.has(hash)) continue
    seen.add(hash)
    wantList.push(hash)
  }
}
