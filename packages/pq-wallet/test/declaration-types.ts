import MultiWallet, {
  generateSecurePassword,
  MIN_PASSWORD_LENGTH,
  PqWallet,
  PQ_RECOVERY_FORMAT,
  encodePqPaymentAddress,
  decodePqPaymentAddress,
} from '../exports/index.js'
declare const pqWallet: PqWallet
declare const quantumWallet: MultiWallet
const pqAddress: Promise<string> = pqWallet.address
const pqPaymentAddress: string = pqWallet.paymentAddress
const pqPaymentKey: Uint8Array = decodePqPaymentAddress(pqPaymentAddress)
const beaconKey: Uint8Array = pqWallet.deriveBeaconStorageKey()
const encodedPqPaymentAddress: string = encodePqPaymentAddress(pqPaymentKey)
const generatedPqRecovery: Promise<string> = pqWallet.generate()
const recoveredPqWallet: Promise<void> = pqWallet.recover('recovery words')
const verifiedPqSignature: Promise<boolean> = quantumWallet.verify(
  new Uint8Array(),
  new Uint8Array(32),
)
const generatedPassword: string = generateSecurePassword()
const minimumPasswordLength: number = MIN_PASSWORD_LENGTH
// @ts-expect-error PQ recovery phrases do not use a generation passphrase.
pqWallet.generate('passphrase')
// @ts-expect-error PQ recovery phrases do not use a passphrase.
pqWallet.recover('recovery words', 'passphrase')
const pqRecoveryFormat: 'LFR2' = PQ_RECOVERY_FORMAT
void pqAddress
void encodedPqPaymentAddress
void beaconKey
void generatedPqRecovery
void recoveredPqWallet
void generatedPassword
void minimumPasswordLength
void pqRecoveryFormat
