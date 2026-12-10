use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use anticipo/rules
use anticipo/types.{
  BurnRight, Buy, Cancel, Listing, MintAction, MintRight, SaleAction,
}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/dao/utils.{token_name_from_ref}
use contracts_library/withdraw_zero

// Anticipo: sell the right to collect a pre-funded, time-released payment.
//
// A flow is a contracts-library linear vesting UTxO (used unmodified) whose
// beneficiary is the `claim_right` script below. Whoever holds the flow's
// claim-right NFT collects; the NFT can be listed at the `sale` script and
// bought in one atomic transaction. See spec/anticipo.md.

/// The claim right: one script that is both the NFT policy and the vesting
/// beneficiary, so a flow's beneficiary hash and its right's policy id are the
/// same value.
///
/// - `mint`: one NFT per flow, named after a spent output so it is unique.
/// - `withdraw`: the library's withdraw-0 authorization for a `Claim`.
/// - `publish`: registers the stake credential withdraw-0 needs.
validator claim_right(vesting_script: ScriptHash) {
  mint(redeemer: MintAction, policy_id: PolicyId, tx: Transaction) {
    let minted = tx.mint
      |> assets.tokens(policy_id)
      |> dict.to_pairs()
    when redeemer is {
      MintRight { seed } -> and {
          list.any(tx.inputs, fn(input) { input.output_reference == seed }),
          minted == [Pair(token_name_from_ref(seed), 1)],
        }
      BurnRight -> list.all(minted, fn(entry) { entry.2nd < 0 })
    }
  }

  withdraw(_redeemer: Data, account: Credential, tx: Transaction) {
    expect Script(own_hash) = account
    rules.authorizes_claim(own_hash, vesting_script, tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

/// Holds a listed claim right. `fee` (lovelace) goes to `treasury` out of the
/// price; `claim_window` (ms) is the least time a buyer keeps to claim before
/// the flow's recovery time. `settings_policy` and `settings_token_name` name
/// the contracts-library Settings instance whose `pause_protocol` stops
/// purchases; they must be parameters so a buyer cannot bring their own.
validator sale(
  right_policy: PolicyId,
  vesting_script: ScriptHash,
  treasury: VerificationKeyHash,
  fee: Int,
  claim_window: Int,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  spend(
    datum: Option<Listing>,
    redeemer: SaleAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(listing) = datum
    when redeemer is {
      Buy ->
        rules.valid_purchase(
          listing,
          own_ref,
          right_policy,
          vesting_script,
          treasury,
          fee,
          claim_window,
          settings_policy,
          settings_token_name,
          tx,
        )
      Cancel -> rules.valid_cancel(listing, tx)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// The claim and sale rules are tested in lib/anticipo/rules.test.ak.

const test_vesting_script =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const test_policy = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

fn test_seed() -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

fn mint_tx(
  spent: OutputReference,
  name: ByteArray,
  quantity: Int,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      transaction.Input {
        output_reference: spent,
        output: transaction.Output {
          address: address.from_verification_key(test_policy),
          value: assets.zero,
          datum: transaction.NoDatum,
          reference_script: None,
        },
      },
    ],
    mint: assets.from_asset(test_policy, name, quantity),
  }
}

fn run_mint(action: MintAction, tx: Transaction) -> Bool {
  claim_right.mint(test_vesting_script, action, test_policy, tx)
}

test mint_one_right_named_after_the_seed() {
  let seed = test_seed()
  run_mint(MintRight { seed }, mint_tx(seed, token_name_from_ref(seed), 1))
}

test mint_two_units() fail {
  let seed = test_seed()
  run_mint(MintRight { seed }, mint_tx(seed, token_name_from_ref(seed), 2))
}

test mint_with_a_chosen_name() fail {
  let seed = test_seed()
  run_mint(MintRight { seed }, mint_tx(seed, "copy-of-another-right", 1))
}

test mint_without_spending_the_seed() fail {
  let seed = test_seed()
  let other = OutputReference { ..seed, output_index: 1 }
  run_mint(MintRight { seed }, mint_tx(other, token_name_from_ref(seed), 1))
}

test burn_a_right() {
  let seed = test_seed()
  run_mint(BurnRight, mint_tx(seed, token_name_from_ref(seed), -1))
}

test mint_through_the_burn_action() fail {
  let seed = test_seed()
  run_mint(BurnRight, mint_tx(seed, token_name_from_ref(seed), 1))
}
