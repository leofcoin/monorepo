// Presentation only. Never feed an untyped digest back into a signature,
// storage key, canonical URL or chain identity comparison.
const H3_ID = /^lfc-pq-research-h3:(block|transaction|chain|contract):([0-9a-f]{128})$/
export function displayIdentifier(value) {
  const text = String(value ?? '—')
  return H3_ID.exec(text)?.[2] ?? text
}

export function compactIdentifier(value, head = 12, tail = 8) {
  const text = displayIdentifier(value)
  return text.length > head + tail + 4 ? `${text.slice(0, head)}…${text.slice(-tail)}` : text
}

// Only block/transaction digests have a supported untyped Explorer lookup.
// Contract and wallet addresses keep their canonical values when copied.
export function copyExplorerIdentifier(value) {
  const text = String(value ?? '')
  const match = H3_ID.exec(text)
  return match && (match[1] === 'block' || match[1] === 'transaction') ? match[2] : text
}

// Render decoded parameters without changing the original signed payload.
export const stringifyDisplayedParameters = value => JSON.stringify(value, (_, item) =>
  typeof item === 'bigint' ? item.toString() : typeof item === 'string' ? displayIdentifier(item) : item, 2)
