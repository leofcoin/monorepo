import { assertChainId } from '@leofcoin/lib/chain-identity'
import { PQ_NETWORK, pqPublicKey } from '@leofcoin/lib/pq'
import { beaconEpochDigest, canonicalBeaconEpochConfig, validateBeaconEpochConfig, type BeaconActivationVote, type BeaconEpochConfig } from './beacon-epoch.js'
import { verifyBeaconActivationMessage } from './beacon-wire.js'

/**
 * The caller must obtain the chain ID, validators contract address, and epoch
 * snapshot from trusted canonical chain state under a defined rotation rule.
 * This does not establish canonicality, validate the DKG, or authorize activation.
 * A detached immutable copy prevents changes to inputs after verification starts.
 */
export const verifyPqBeaconActivationCertificate = async (
  validatorsAddress: string,
  chainId: string,
  snapshot: { epoch: bigint; validators: readonly string[] },
  input: { config: BeaconEpochConfig; certificate: BeaconActivationVote[] }
): Promise<Readonly<{
  config: Readonly<{ epoch: bigint; threshold: number; validators: readonly string[];
    dealers: readonly Readonly<{ validator: string; commitments: readonly string[] }>[] }>
  certificate: readonly Readonly<BeaconActivationVote>[]
}> | undefined> => {
  try { assertChainId(chainId) } catch { return undefined }
  if (typeof validatorsAddress !== 'string' || !validatorsAddress || !input || !input.config ||
    !snapshot || typeof snapshot.epoch !== 'bigint' || snapshot.epoch < 0n ||
    snapshot.epoch > 0xffffffffffffffffn || !Array.isArray(snapshot.validators) ||
    snapshot.validators.some((validator) => typeof validator !== 'string') ||
    !validateBeaconEpochConfig(input.config)) return undefined
  const config = canonicalBeaconEpochConfig(input.config)
  if (snapshot.epoch !== config.epoch) return undefined
  const validators = [...snapshot.validators].sort()
  if (validators.length !== config.validators.length ||
    new Set(validators).size !== validators.length ||
    validators.some((validator, index) => validator !== config.validators[index])) return undefined
  for (const validator of validators) {
    try { pqPublicKey(validator) } catch { return undefined }
  }
  if (!Array.isArray(input.certificate) || input.certificate.length < config.threshold ||
    input.certificate.length > validators.length) return undefined
  const digest = beaconEpochDigest(config)
  const members = new Set(validators)
  const voters = new Set<string>()
  const certificate: BeaconActivationVote[] = []
  for (const vote of input.certificate) {
    if (!vote || vote.epoch !== config.epoch || vote.configDigest !== digest ||
      typeof vote.from !== 'string' || !members.has(vote.from) || voters.has(vote.from) ||
      typeof vote.signature !== 'string' || !vote.signature) return undefined
    voters.add(vote.from)
    certificate.push({ epoch: vote.epoch, configDigest: vote.configDigest, from: vote.from, signature: vote.signature })
  }
  // All untrusted fields are copied before the first await.
  for (const vote of certificate) {
    if (!(await verifyBeaconActivationMessage(validatorsAddress, vote, PQ_NETWORK, chainId))) return undefined
  }
  return Object.freeze({
    config: Object.freeze({
      epoch: config.epoch,
      threshold: config.threshold,
      validators: Object.freeze(config.validators),
      dealers: Object.freeze(config.dealers.map(({ validator, commitments }) =>
        Object.freeze({ validator, commitments: Object.freeze(commitments) })))
    }),
    certificate: Object.freeze(certificate.map((vote) => Object.freeze(vote)))
  })
}
