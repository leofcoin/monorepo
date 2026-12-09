import type { BeaconActivationVote, BeaconEpochConfig } from './beacon-epoch.d.ts'

/** Caller must supply the trusted chain ID, contract address and epoch snapshot; does not authorize activation. */
export function verifyPqBeaconActivationCertificate(
  validatorsAddress: string,
  chainId: string,
  snapshot: { epoch: bigint; validators: readonly string[] },
  input: { config: BeaconEpochConfig; certificate: BeaconActivationVote[] }
): Promise<Readonly<{
  config: Readonly<{ epoch: bigint; threshold: number; validators: readonly string[];
    dealers: readonly Readonly<{ validator: string; commitments: readonly string[] }>[] }>
  certificate: readonly Readonly<BeaconActivationVote>[]
}> | undefined>
