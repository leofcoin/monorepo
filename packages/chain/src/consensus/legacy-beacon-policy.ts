// BLS12-381 and secp256k1 ECDH are classical cryptography. These detached
// research/test helpers must never be treated as a PQ or mainnet beacon.
export const legacyBeaconAllowed = (network: string): boolean =>
  network === 'leofcoin' || network === 'leofcoin:peach'

export const assertLegacyBeaconNetwork = (network: string) => {
  if (!legacyBeaconAllowed(network)) throw new Error('Legacy BLS beacon is restricted to a classical test network')
}

export const isPqBeaconParticipant = (participant: unknown): boolean =>
  typeof participant === 'string' && participant.startsWith('lfc-pq')

export const assertLegacyBeaconParticipant = (participant: unknown) => {
  if (isPqBeaconParticipant(participant))
    throw new Error('Legacy BLS beacon is restricted to a classical test network and identities')
}
