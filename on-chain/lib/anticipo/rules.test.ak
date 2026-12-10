use aiken/interval
use anticipo/rules.{
  authorizes_claim, backs_listing, named_right, valid_cancel, valid_purchase,
}
use anticipo/types.{Listing} as anticipo_types
use cardano/address.{
  Address, Inline, Script, VerificationKey, from_script, from_verification_key,
}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting_types
use protocol_settings.{ProtocolSettings}

// ------------------------------ FIXTURES -------------------------------------

const right_policy = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const vesting_script =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const sale_script = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const treasury = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const seller = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const issuer = #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

const stranger = #"99999999999999999999999999999999999999999999999999999999"

const right_name = "right-1"

const other_right = "right-2"

const fee = 1_500_000

const claim_window = 500

const settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

const settings_token_name = "settings"

const other_settings_policy =
  #"22222222222222222222222222222222222222222222222222222222"

fn ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

/// A flow of 100 ada released between t=1000 and t=2000, recoverable from 3000.
fn flow_datum(name: ByteArray) -> VestingDatum {
  VestingDatum {
    beneficiary: Script(right_policy),
    locker: VerificationKey(issuer),
    vesting: [
      VestedAsset { policy: "", name: "", total: 100_000_000 },
      VestedAsset { policy: right_policy, name, total: 0 },
    ],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn flow_output(datum: VestingDatum, lovelace: Int) -> Output {
  Output {
    address: from_script(vesting_script),
    value: from_lovelace(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn listing() -> Listing {
  Listing {
    seller: from_verification_key(seller),
    right_name,
    price: 48_000_000,
    min_balance: 60_000_000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn listing_input(index: Int, held_right: ByteArray) -> Input {
  Input {
    output_reference: ref(index),
    output: Output {
      address: from_script(sale_script),
      value: from_lovelace(2_000_000) |> add(right_policy, held_right, 1),
      datum: InlineDatum(listing()),
      reference_script: None,
    },
  }
}

fn wallet_input(
  index: Int,
  key: ByteArray,
  held_right: Option<ByteArray>,
) -> Input {
  let value = when held_right is {
    Some(name) -> from_lovelace(5_000_000) |> add(right_policy, name, 1)
    None -> from_lovelace(5_000_000)
  }
  Input {
    output_reference: ref(index),
    output: Output {
      address: from_verification_key(key),
      value,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn payment(key: ByteArray, lovelace: Int) -> Output {
  Output {
    address: from_verification_key(key),
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// The right arriving at `key`'s wallet.
fn delivery(key: ByteArray, name: ByteArray) -> Output {
  Output {
    address: from_verification_key(key),
    value: from_lovelace(2_000_000) |> add(right_policy, name, 1),
    datum: NoDatum,
    reference_script: None,
  }
}

/// A Settings UTxO holding `policy`'s settings NFT, with `current` applied and
/// `next` pending.
fn settings_input_of(
  policy: ByteArray,
  current: Data,
  next: Option<Data>,
) -> Input {
  Input {
    output_reference: ref(9),
    output: Output {
      address: from_script(policy),
      value: from_lovelace(2_000_000) |> add(policy, settings_token_name, 1),
      datum: InlineDatum(
        SettingsDatum {
          current,
          next,
          next_apply: when next is {
            Some(_) -> Some(5000)
            None -> None
          },
        },
      ),
      reference_script: None,
    },
  }
}

fn pause(paused: Bool) -> Data {
  let settings: Data = ProtocolSettings { pause_protocol: paused }
  settings
}

/// The deployment's Settings UTxO with `paused` applied and nothing pending.
fn settings_input(paused: Bool) -> Input {
  settings_input_of(settings_policy, pause(paused), None)
}

/// The purchase with `settings` in place of the deployment's Settings UTxO.
fn with_settings(tx: Transaction, settings: List<Input>) -> Transaction {
  expect [backing, ..] = tx.reference_inputs
  Transaction { ..tx, reference_inputs: [backing, ..settings] }
}

/// A correct purchase: one listing spent, the live flow referenced, purchases
/// open in Settings, valid well before recovery. The seller gets price - fee plus the listing's 2 ada and
/// the buyer (`stranger`) signs and receives the right.
fn purchase_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [listing_input(0, right_name), wallet_input(1, stranger, None)],
    reference_inputs: [
      Input {
        output_reference: ref(7),
        output: flow_output(flow_datum(right_name), 60_000_000),
      },
      settings_input(False),
    ],
    outputs: [
      payment(seller, 48_500_000),
      payment(treasury, fee),
      delivery(stranger, right_name),
    ],
    extra_signatories: [stranger],
    validity_range: interval.between(1400, 1500),
  }
}

fn with_backing(tx: Transaction, backing: Output) -> Transaction {
  Transaction {
    ..tx,
    reference_inputs: [
      Input { output_reference: ref(7), output: backing },
      settings_input(False),
    ],
  }
}

fn run_purchase(tx: Transaction) -> Bool {
  run_purchase_of(listing(), tx)
}

fn run_purchase_of(listed: Listing, tx: Transaction) -> Bool {
  valid_purchase(
    listed,
    ref(0),
    right_policy,
    vesting_script,
    treasury,
    fee,
    claim_window,
    settings_policy,
    settings_token_name,
    tx,
  )
}

/// A claim: the flow is spent and `holder_input` is what the claimer brings.
fn claim_tx(holder_input: Input) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: ref(7),
        output: flow_output(flow_datum(right_name), 100_000_000),
      },
      holder_input,
    ],
  }
}

fn run_claim(tx: Transaction) -> Bool {
  authorizes_claim(right_policy, vesting_script, tx)
}

// ------------------------------ FLOW SHAPE -----------------------------------

test names_the_tagged_right() {
  named_right(flow_datum(right_name), right_policy) == Some(right_name)
}

test rejects_key_beneficiary() {
  let datum = VestingDatum {
    ..flow_datum(right_name),
    beneficiary: VerificationKey(seller),
  }
  named_right(datum, right_policy) == None
}

test rejects_two_tagged_rights() {
  let base = flow_datum(right_name)
  let datum = VestingDatum {
    ..base,
    vesting: [
      VestedAsset { policy: "", name: "", total: 100_000_000 },
      VestedAsset { policy: right_policy, name: right_name, total: 0 },
      VestedAsset { policy: right_policy, name: other_right, total: 0 },
    ],
  }
  named_right(datum, right_policy) == None
}

test rejects_tag_that_locks_the_right() {
  let datum = VestingDatum {
    ..flow_datum(right_name),
    vesting: [
      VestedAsset { policy: "", name: "", total: 100_000_000 },
      VestedAsset { policy: right_policy, name: right_name, total: 1 },
    ],
  }
  named_right(datum, right_policy) == None
}

test rejects_schedule_that_cannot_be_claimed() {
  let datum = VestingDatum { ..flow_datum(right_name), start_time: 2000 }
  named_right(datum, right_policy) == None
}

test rejects_recovery_before_end() {
  let datum = VestingDatum { ..flow_datum(right_name), recovery_time: 1500 }
  named_right(datum, right_policy) == None
}

// -------------------------------- CLAIM --------------------------------------

test claim_with_the_right() {
  run_claim(claim_tx(wallet_input(1, seller, Some(right_name))))
}

test claim_without_the_right() fail {
  run_claim(claim_tx(wallet_input(1, stranger, None)))
}

test claim_with_another_flows_right() fail {
  run_claim(claim_tx(wallet_input(1, stranger, Some(other_right))))
}

test claim_with_the_right_only_referenced() fail {
  let tx = claim_tx(wallet_input(1, stranger, None))
  run_claim(
    Transaction {
      ..tx,
      reference_inputs: [wallet_input(2, seller, Some(right_name))],
    },
  )
}

test claim_from_two_flows_at_once() fail {
  let tx = claim_tx(wallet_input(1, seller, Some(right_name)))
  let second_flow = Input {
    output_reference: ref(8),
    output: flow_output(flow_datum(other_right), 100_000_000),
  }
  run_claim(Transaction { ..tx, inputs: [second_flow, ..tx.inputs] })
}

test claim_from_a_flow_paying_a_key() fail {
  let datum = VestingDatum {
    ..flow_datum(right_name),
    beneficiary: VerificationKey(seller),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: ref(7),
        output: flow_output(datum, 100_000_000),
      },
      wallet_input(1, seller, Some(right_name)),
    ],
  }
  run_claim(tx)
}

// ------------------------------- BACKING -------------------------------------

test backing_matches_listing() {
  backs_listing(
    flow_output(flow_datum(right_name), 60_000_000),
    listing(),
    right_policy,
    vesting_script,
  )
}

// ------------------------------- PURCHASE ------------------------------------

test purchase_ok() {
  run_purchase(purchase_tx())
}

test purchase_without_backing() fail {
  run_purchase(
    Transaction { ..purchase_tx(), reference_inputs: [settings_input(False)] },
  )
}

// The seller fabricates a flow paying to their own key, to claim after selling.
test purchase_backed_by_flow_paying_the_seller() fail {
  let datum = VestingDatum {
    ..flow_datum(right_name),
    beneficiary: VerificationKey(seller),
  }
  run_purchase(purchase_tx() |> with_backing(flow_output(datum, 60_000_000)))
}

test purchase_backed_by_another_flow() fail {
  run_purchase(
    purchase_tx()
      |> with_backing(flow_output(flow_datum(other_right), 60_000_000)),
  )
}

test purchase_with_less_balance_than_listed() fail {
  run_purchase(
    purchase_tx()
      |> with_backing(flow_output(flow_datum(right_name), 59_999_999)),
  )
}

// A fabricated flow whose recovery is sooner than the listing states.
test purchase_with_earlier_recovery_than_listed() fail {
  let datum = VestingDatum { ..flow_datum(right_name), recovery_time: 2500 }
  run_purchase(purchase_tx() |> with_backing(flow_output(datum, 60_000_000)))
}

test purchase_with_later_end_than_listed() fail {
  let datum = VestingDatum { ..flow_datum(right_name), end_time: 2900 }
  run_purchase(purchase_tx() |> with_backing(flow_output(datum, 60_000_000)))
}

test purchase_backed_at_a_staked_address() fail {
  let output = flow_output(flow_datum(right_name), 60_000_000)
  let staked = Output {
    ..output,
    address: Address {
      payment_credential: Script(vesting_script),
      stake_credential: Some(Inline(VerificationKey(seller))),
    },
  }
  run_purchase(purchase_tx() |> with_backing(staked))
}

test purchase_backed_by_a_lookalike_script() fail {
  let output = flow_output(flow_datum(right_name), 60_000_000)
  let lookalike = Output { ..output, address: from_script(sale_script) }
  run_purchase(purchase_tx() |> with_backing(lookalike))
}

// Buying and claiming in one transaction: the flow is spent, not referenced.
test purchase_that_also_claims() fail {
  let tx = purchase_tx()
  let flow = Input {
    output_reference: ref(8),
    output: flow_output(flow_datum(right_name), 60_000_000),
  }
  run_purchase(Transaction { ..tx, inputs: [flow, ..tx.inputs] })
}

// Two listings in one transaction, hoping one payment satisfies both.
test purchase_of_two_listings() fail {
  let tx = purchase_tx()
  run_purchase(
    Transaction { ..tx, inputs: [listing_input(3, other_right), ..tx.inputs] },
  )
}

test purchase_of_listing_holding_another_right() fail {
  let tx = purchase_tx()
  run_purchase(
    Transaction {
      ..tx,
      inputs: [listing_input(0, other_right), wallet_input(1, stranger, None)],
    },
  )
}

test purchase_underpaying_the_seller() fail {
  run_purchase(
    Transaction {
      ..purchase_tx(),
      outputs: [
        payment(seller, 48_499_999),
        payment(treasury, fee),
        delivery(stranger, right_name),
      ],
    },
  )
}

test purchase_without_fee() fail {
  run_purchase(
    Transaction {
      ..purchase_tx(),
      outputs: [payment(seller, 50_000_000), delivery(stranger, right_name)],
    },
  )
}

test purchase_paying_someone_else() fail {
  run_purchase(
    Transaction {
      ..purchase_tx(),
      outputs: [
        payment(stranger, 48_500_000),
        payment(treasury, fee),
        delivery(stranger, right_name),
      ],
    },
  )
}

// Valid until 2500 would leave less than `claim_window` before recovery.
test purchase_too_close_to_recovery() fail {
  run_purchase(
    Transaction {
      ..purchase_tx(),
      validity_range: interval.between(1400, 2500),
    },
  )
}

test purchase_without_upper_bound() fail {
  run_purchase(
    Transaction { ..purchase_tx(), validity_range: interval.after(1400) },
  )
}

fn paying_only() -> List<Output> {
  [payment(seller, 48_500_000), payment(treasury, fee)]
}

// The seller is paid but the right goes nowhere the buyer controls.
test purchase_that_keeps_the_right_from_the_buyer() fail {
  run_purchase(Transaction { ..purchase_tx(), outputs: paying_only() })
}

// The right goes to a wallet that did not sign the purchase.
test purchase_delivering_to_a_non_signer() fail {
  run_purchase(
    Transaction {
      ..purchase_tx(),
      outputs: [delivery(issuer, right_name), ..paying_only()],
    },
  )
}

test purchase_delivering_to_a_script() fail {
  let at_script = Output {
    ..delivery(stranger, right_name),
    address: from_script(sale_script),
  }
  run_purchase(
    Transaction { ..purchase_tx(), outputs: [at_script, ..paying_only()] },
  )
}

test purchase_delivering_another_right() fail {
  run_purchase(
    Transaction {
      ..purchase_tx(),
      outputs: [delivery(stranger, other_right), ..paying_only()],
    },
  )
}

test purchase_that_burns_the_right() fail {
  run_purchase(
    Transaction {
      ..purchase_tx(),
      outputs: paying_only(),
      mint: assets.from_asset(right_policy, right_name, -1),
    },
  )
}

// Minting under the right policy next to a purchase is refused even when the
// right is delivered.
test purchase_that_mints_a_right() fail {
  run_purchase(
    Transaction {
      ..purchase_tx(),
      mint: assets.from_asset(right_policy, other_right, 1),
    },
  )
}

/// The flow and its listing with other dates; `claim_window` is 500.
fn dated_purchase(end_time: Int, recovery_time: Int) -> Bool {
  let datum = VestingDatum { ..flow_datum(right_name), end_time, recovery_time }
  run_purchase_of(
    Listing { ..listing(), end_time, recovery_time },
    purchase_tx() |> with_backing(flow_output(datum, 60_000_000)),
  )
}

// Bought early, but the balance fully releases one tick before the issuer may
// recover it: the buyer would have no time to claim it all.
test purchase_of_flow_ending_right_before_recovery() fail {
  dated_purchase(2999, 3000)
}

test purchase_of_flow_ending_just_inside_the_window() fail {
  dated_purchase(2501, 3000)
}

test purchase_of_flow_ending_exactly_a_window_before_recovery() {
  dated_purchase(2500, 3000)
}

// -------------------------------- CANCEL -------------------------------------

test cancel_by_seller() {
  valid_cancel(
    listing(),
    Transaction { ..placeholder, extra_signatories: [seller] },
  )
}

test cancel_by_someone_else() fail {
  valid_cancel(
    listing(),
    Transaction { ..placeholder, extra_signatories: [stranger] },
  )
}

// --------------------------------- PAUSE -------------------------------------

test purchase_while_paused() fail {
  run_purchase(purchase_tx() |> with_settings([settings_input(True)]))
}

test purchase_without_settings() fail {
  run_purchase(purchase_tx() |> with_settings([]))
}

test purchase_with_another_settings_instance() fail {
  run_purchase(
    purchase_tx()
      |> with_settings([settings_input_of(other_settings_policy, pause(False), None)]),
  )
}

test purchase_with_malformed_settings() fail {
  run_purchase(
    purchase_tx() |> with_settings([settings_input_of(settings_policy, 0, None)]),
  )
}

test purchase_while_a_pause_is_only_proposed() {
  run_purchase(
    purchase_tx()
      |> with_settings(
          [settings_input_of(settings_policy, pause(False), Some(pause(True)))],
        ),
  )
}

test purchase_while_an_unpause_is_only_proposed() fail {
  run_purchase(
    purchase_tx()
      |> with_settings(
          [settings_input_of(settings_policy, pause(True), Some(pause(False)))],
        ),
  )
}

test cancel_by_seller_while_paused() {
  valid_cancel(
    listing(),
    Transaction {
      ..placeholder,
      reference_inputs: [settings_input(True)],
      extra_signatories: [seller],
    },
  )
}

test claim_with_the_right_while_paused() {
  run_claim(
    Transaction {
      ..claim_tx(wallet_input(1, seller, Some(right_name))),
      reference_inputs: [settings_input(True)],
    },
  )
}
