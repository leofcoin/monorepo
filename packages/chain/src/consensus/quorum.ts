export { quorumThreshold } from '@leofcoin/lib/contract-linker'

const coordinate = (value: number | bigint) => {
  if ((typeof value !== 'bigint' && !Number.isSafeInteger(value)) || value < 0 || value > Number.MAX_SAFE_INTEGER)
    throw new Error('Invalid consensus coordinate')
  return BigInt(value)
}

// The validator set is sorted once by the caller. Never round height + round
// through Number: their sum need not be representable even when each is.
export function proposerFor(validators: string[], height: number | bigint, round: number | bigint) {
  if (!validators.length || validators.some((id, i) => typeof id !== 'string' || !id || (i > 0 && validators[i - 1] >= id)))
    throw new Error('Expected an ordered, unique validator set')
  return validators[Number((coordinate(height) + coordinate(round)) % BigInt(validators.length))]
}
