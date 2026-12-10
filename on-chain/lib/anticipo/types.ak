//// On-chain types for Anticipo. See `spec/anticipo.md`.

use cardano/address.{Address}
use cardano/assets.{AssetName}
use cardano/transaction.{OutputReference}

/// Redeemer of the claim-right minting policy.
pub type MintAction {
  /// Mint the single claim right named after `seed`, which must be spent.
  MintRight { seed: OutputReference }
  /// Burn claim rights. Always allowed: burning cannot hurt anyone else.
  BurnRight
}

/// A claim right offered for sale. Besides the price, it states what the buyer
/// acquires; `Buy` checks those terms against the real vesting UTxO.
pub type Listing {
  /// Who is paid on `Buy` and who may `Cancel`. Must be a key address.
  seller: Address,
  /// Name of the claim-right NFT held by the listing UTxO.
  right_name: AssetName,
  /// Lovelace the buyer pays in total; the protocol fee is taken out of it.
  price: Int,
  /// Lovelace the vesting UTxO must still hold at purchase time.
  min_balance: Int,
  /// The flow's `end_time` (POSIX ms): from then on the whole balance is claimable.
  end_time: Int,
  /// The flow's `recovery_time` (POSIX ms): from then on the issuer may take
  /// back whatever was not claimed.
  recovery_time: Int,
}

/// Redeemer of the sale validator.
pub type SaleAction {
  Buy
  Cancel
}
