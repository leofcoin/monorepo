declare const state: { lastBlock?: { timestamp?: number } } | undefined

// when state is stored it get encoded as a string to  so we need to reformat balances back to BigInts
export const restoreBalances = (balances) => {
  const _balances = {}
  for (const address of Object.keys(balances ?? {})) {
    if (address in Object.prototype) throw new Error('Invalid balance address')
    _balances[address] = BigInt(balances[address])
  }
  return _balances
}

export const restoreApprovals = (approvals) => {
  const _approvals = {}
  for (const owner of Object.keys(approvals ?? {})) {
    if (owner in Object.prototype) throw new Error('Invalid approval address')
    const entries = {}
    for (const operator of Object.keys(approvals[owner])) {
      if (operator in Object.prototype) throw new Error('Invalid approval address')
      entries[operator] = BigInt(approvals[owner][operator])
    }
    _approvals[owner] = entries
  }
  return _approvals
}
