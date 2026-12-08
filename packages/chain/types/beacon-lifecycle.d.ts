import type { BeaconActivationVote, BeaconEpochConfig } from './beacon-epoch.d.ts'
import type { PqIdentityProvider } from '@leofcoin/lib/pq'
export type ActiveBeaconEpoch = { certificate: BeaconActivationVote[]; config: BeaconEpochConfig }
export type PrivateBeaconEpoch = { encryptionPrivateKey: string; epoch: bigint; secretShare: string }
export type BeaconSealingCredential = ((bytes: Uint8Array) => Promise<Uint8Array>) |
  (PqIdentityProvider & { readonly chainId: string | undefined; deriveBeaconStorageKey(): Uint8Array | Promise<Uint8Array> })
export function persistPublicBeaconEpoch(store: object, network: string, active: ActiveBeaconEpoch, chainId?: string): Promise<void>
export function loadPublicBeaconEpoch(store: object, network: string, epoch: bigint, chainId?: string): Promise<ActiveBeaconEpoch | undefined>
export function persistPrivateBeaconEpoch(
  store: object,
  network: string,
  validator: string,
  record: PrivateBeaconEpoch,
  credential: BeaconSealingCredential,
  randomNonce?: () => Uint8Array
): Promise<void>
export function loadPrivateBeaconEpoch(
  store: object,
  network: string,
  validator: string,
  epoch: bigint,
  credential: BeaconSealingCredential
): Promise<PrivateBeaconEpoch | undefined>
export function clearBeaconEpochStorage(stores: object[], network: string, chainId?: string): Promise<void>
export function restoreBeaconLifecycle(
  publicStore: object,
  privateStore: object,
  network: string,
  validator: string,
  height: number,
  epochLength: number,
  credential: BeaconSealingCredential
): Promise<{ lifecycle: BeaconLifecycle; privateEpoch?: PrivateBeaconEpoch }>
export class BeaconLifecycle {
  /** Supply the trusted network; the classical lifecycle cannot activate a PQ beacon. */
  constructor(epochLength: number, network?: string)
  readonly epochLength: number
  epochAtHeight(height: number): bigint
  ceremonyEpoch(height: number): bigint
  stage(active: ActiveBeaconEpoch): void
  restore(active: ActiveBeaconEpoch): void
  advance(height: number): ActiveBeaconEpoch | undefined
  readonly active: ActiveBeaconEpoch | undefined
}
