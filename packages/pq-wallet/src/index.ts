import PqWallet, { PQ_NETWORK } from './pq-wallet.js';

class MultiWallet extends PqWallet {
  constructor(network: string = PQ_NETWORK, accountIndex = 0) {
    if (network !== PQ_NETWORK)
      throw new TypeError(`Unsupported quantum-resistant network: ${network}`);
    super(accountIndex);
  }
}

export { MultiWallet as default, MultiWallet };
export {
  default as PqWallet,
  PQ_ADDRESS_PREFIX,
  PQ_PAYMENT_PREFIX,
  PQ_NETWORK,
  PQ_PUBLIC_KEY_BYTES,
  PQ_SCHEME,
  PQ_SIGNATURE_BYTES,
  PQ_WALLET_PROFILE_FORMAT,
  PQ_WALLET_PROFILE_VERSION,
  encodePqPaymentAddress,
  decodePqPaymentAddress,
} from './pq-wallet.js';
export type { PqWalletProfile } from './pq-wallet.js';
export { PQ_RECOVERY_FORMAT } from './pq-recovery.js';
export {
  DEFAULT_SECURE_PASSWORD_LENGTH,
  generateSecurePassword,
  MIN_PASSWORD_LENGTH,
} from './password.js';
