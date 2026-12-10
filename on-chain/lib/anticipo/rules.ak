//// Validation rules of Anticipo, kept apart from the validators so they can be
//// unit-tested. See `spec/anticipo.md`.
////
//// A flow is a contracts-library linear vesting UTxO, used unmodified, whose
//// beneficiary is the claim-right script. Its immutable datum has no free
//// field, so the flow names its claim right through a zero-total entry in the
//// vesting bundle: the library accepts it and it requires no remainder.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval
use anticipo/types.{Listing} as anticipo_types
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use contracts_library/vesting/types.{VestingDatum} as vesting_types
use protocol_settings

/// The claim right a vesting datum pays to, or `None` unless the datum has the
/// exact shape of an Anticipo flow: the claim-right script as beneficiary, an
/// ada entry followed by a single zero-total entry naming the right, and a
/// well-formed schedule.
///
/// The exact shape matters. A second tagged entry would let two rights claim
/// the same balance, and a malformed bundle or schedule can never be claimed
/// (the library rejects it), only recovered by the locker.
pub fn named_right(
  datum: VestingDatum,
  right_policy: PolicyId,
) -> Option<AssetName> {
  when datum.vesting is {
    [ada, tag] ->
      if and {
        datum.beneficiary == Script(right_policy),
        ada.policy == assets.ada_policy_id,
        ada.name == assets.ada_asset_name,
        ada.total >= 0,
        tag.policy == right_policy,
        tag.total == 0,
        datum.start_time < datum.end_time,
        datum.end_time < datum.recovery_time,
      } {
        Some(tag.name)
      } else {
        None
      }
    _ -> None
  }
}

fn is_at_script(input: Input, script: ScriptHash) -> Bool {
  input.output.address.payment_credential == Script(script)
}

/// Does the transaction hold the claim right of the flow it claims from?
///
/// This runs once per transaction (withdraw-0) but would satisfy every vesting
/// input naming this script as beneficiary, so exactly one vesting input is
/// allowed. The right must come from a spent input: whoever controls that
/// input authorized the claim.
pub fn authorizes_claim(
  right_policy: PolicyId,
  vesting_script: ScriptHash,
  tx: Transaction,
) -> Bool {
  expect [flow] = list.filter(tx.inputs, is_at_script(_, vesting_script))
  expect InlineDatum(raw) = flow.output.datum
  expect datum: VestingDatum = raw
  expect Some(right_name) = named_right(datum, right_policy)
  list.any(
    tx.inputs,
    fn(input) {
      assets.quantity_of(input.output.value, right_policy, right_name) >= 1
    },
  )
}

/// Is `output` a live flow that backs `listing`? It must sit at the plain
/// vesting script address, pay to the listed right, carry the listed dates and
/// still hold the listed balance.
pub fn backs_listing(
  output: Output,
  listing: Listing,
  right_policy: PolicyId,
  vesting_script: ScriptHash,
) -> Bool {
  when output.datum is {
    InlineDatum(raw) ->
      if raw is datum: VestingDatum {
        and {
          output.address == address.from_script(vesting_script),
          named_right(datum, right_policy) == Some(listing.right_name),
          datum.end_time == listing.end_time,
          datum.recovery_time == listing.recovery_time,
          assets.lovelace_of(output.value) >= listing.min_balance,
        }
      } else {
        False
      }
    _ -> False
  }
}

fn pays(outputs: List<Output>, to: Address, lovelace: Int) -> Bool {
  list.any(
    outputs,
    fn(output) {
      output.address == to && assets.lovelace_of(output.value) >= lovelace
    },
  )
}

/// Does a key that signed the transaction receive the right? The right cannot
/// be routed to anyone who did not agree. This does not say who funds the
/// purchase: with several signers, any of them may be the receiver.
fn delivers(
  tx: Transaction,
  right_policy: PolicyId,
  right_name: AssetName,
) -> Bool {
  list.any(
    tx.outputs,
    fn(output) {
      when output.address.payment_credential is {
        VerificationKey(key) -> and {
            assets.quantity_of(output.value, right_policy, right_name) == 1,
            list.has(tx.extra_signatories, key),
          }
        _ -> False
      }
    },
  )
}

/// Are purchases open? Reads the deployment's contracts-library Settings UTxO,
/// which the transaction must carry as a reference input, and fails without
/// it. Only its applied (`current`) value counts: a pending proposal changes
/// nothing until it is applied.
pub fn purchases_open(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  !protocol_settings.read(tx, settings_policy, settings_token_name).pause_protocol
}

/// Full validation of a purchase.
///
/// The guarantee is checked here, not at issuance: creating a vesting output
/// runs no script, so anyone can fabricate one. The buyer is safe because the
/// transaction must reference a real flow matching the listing, and because
/// nobody can claim from it while the right sits in the listing.
///
/// The pause only stops purchases: claiming and cancelling a listing never
/// read Settings, so the operator cannot freeze anyone's funds.
pub fn valid_purchase(
  listing: Listing,
  own_ref: OutputReference,
  right_policy: PolicyId,
  vesting_script: ScriptHash,
  treasury: VerificationKeyHash,
  fee: Int,
  claim_window: Int,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  tx: Transaction,
) -> Bool {
  expect Some(own_input) = transaction.find_input(tx.inputs, own_ref)
  let own_credential = own_input.output.address.payment_credential
  and {
    purchases_open(tx, settings_policy, settings_token_name),
    // One listing per transaction, so a payment cannot satisfy two of them.
    list.count(
      tx.inputs,
      fn(input) { input.output.address.payment_credential == own_credential },
    ) == 1,
    // The listing really holds the right it describes.
    assets.quantity_of(own_input.output.value, right_policy, listing.right_name) == 1,
    listing.min_balance > 0,
    listing.price > fee,
    // The right leaves the listing whole and reaches a signer: a purchase
    // neither burns it nor mints another one.
    assets.tokens(tx.mint, right_policy) == dict.empty,
    delivers(tx, right_policy, listing.right_name),
    // The backing is read, never spent: no claim can ride along a purchase.
    !list.any(tx.inputs, is_at_script(_, vesting_script)),
    list.any(
      tx.reference_inputs,
      fn(input) {
        backs_listing(input.output, listing, right_policy, vesting_script)
      },
    ),
    // The whole balance is claimable from `end_time`, so the buyer needs
    // `claim_window` after it, and not only after the purchase.
    listing.end_time <= listing.recovery_time - claim_window,
    interval.is_entirely_before(
      tx.validity_range,
      listing.recovery_time - claim_window,
    ),
    // The seller gets the price minus the fee, plus the ada that carried the
    // right in the listing, which would otherwise leak to the buyer.
    pays(
      tx.outputs,
      listing.seller,
      listing.price - fee + assets.lovelace_of(own_input.output.value),
    ),
    pays(tx.outputs, address.from_verification_key(treasury), fee),
  }
}

/// Only the seller may withdraw a listing.
pub fn valid_cancel(listing: Listing, tx: Transaction) -> Bool {
  expect VerificationKey(seller_key) = listing.seller.payment_credential
  list.has(tx.extra_signatories, seller_key)
}
