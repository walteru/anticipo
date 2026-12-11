# Anticipo

Sell the right to collect a pre-funded, time-released payment.

An issuer locks ada that is released linearly over time. Whoever holds the
flow's **claim right** (an NFT) collects it. The holder can list the right at a
fixed price; a buyer pays and takes over the right in one atomic transaction,
then keeps collecting until the end.

Status: the claim and sale rules below, including the Settings pause on
purchases, are implemented, tested on a local devnet and deployed on Preprod.
The frontend (`../frontend/`) covers every transaction a holder, buyer or
issuer makes, except Recover.

## Actors

| Actor | Role |
|---|---|
| Issuer | Funds a flow. May recover what was not claimed after `recovery_time`. |
| Holder | Whoever holds the claim right. Collects, lists, or withdraws a listing. |
| Buyer | Pays the listed price and becomes the holder. |
| Treasury | Receives the flat fee of every sale. |
| Operator | Holds the key of the Settings instance; may pause and unpause purchases. |

## Assets

- **Flow balance**: ada locked in the contracts-library linear vesting script.
- **Claim right**: one NFT per flow, under the `claim_right` policy. Its name is
  `blake2b_256(serialise(seed))` for an output `seed` spent when minting, so it
  cannot be minted twice.

## Scripts

### Linear vesting (contracts-library, unmodified)

Holds the balance and enforces the schedule. Anticipo sets its datum to:

| Field | Value |
|---|---|
| `beneficiary` | `Script(claim_right)` |
| `locker` | the issuer's key |
| `vesting` | `[ (ada, total), (claim_right policy, right name, 0) ]` |
| `start_time`, `end_time`, `recovery_time` | the schedule, POSIX ms |

The datum is immutable and has no free field. The zero-total second entry is
how a flow names its claim right: the library accepts a zero total and requires
no remainder for it.

### `claim_right(vesting_script)`

One script with three purposes, so a flow's beneficiary hash and its right's
policy id are the same value.

- **mint** `MintRight { seed }`: `seed` is spent and exactly one token named
  after it is minted. `BurnRight`: only burns.
- **withdraw** (the library's withdraw-0 authorization of a `Claim`): the
  transaction spends exactly one vesting input, that input has the datum shape
  above, and the right it names is held by a spent input.
- **publish**: accepts registering the script's stake credential and nothing
  else. The registration deposit is therefore never refunded.

### Settings (contracts-library, unmodified)

The typed Settings validator, shipped precompiled in `@contracts-library/meshjs`.
One instance per deployment, identified by its NFT. Its applied value is
`ProtocolSettings { pause_protocol: Bool }`; a change is proposed, then applied
by the operator's key once the proposal's validity window has closed. A pending
proposal has no effect until it is applied.

### `sale(right_policy, vesting_script, treasury, fee, claim_window, settings_policy, settings_token_name)`

Holds a listed right with this datum:

| Field | Meaning |
|---|---|
| `seller` | Key address paid on purchase; its key may cancel. |
| `right_name` | The listed right. |
| `price` | Lovelace the buyer pays in total; the fee comes out of it. |
| `min_balance` | Lovelace the flow must still hold when bought. |
| `end_time`, `recovery_time` | The flow's dates. |

- **Cancel**: signed by the seller's key. Does not read Settings.
- **Buy**: see the next section.

`settings_policy` and `settings_token_name` name the Settings NFT. They are
parameters, so a buyer cannot bring a Settings UTxO of their own.

## The purchase guarantee

Creating a vesting output runs no script, so anyone can fabricate a flow or
mint a right with nothing behind it. Anticipo therefore trusts nothing about
issuance and checks the backing at purchase time. `Buy` requires:

0. Purchases are open: a reference input holds the deployment's Settings NFT
   and its applied value has `pause_protocol = False`. Without that reference
   input the purchase fails.
1. Exactly one input from the sale script (one listing per transaction).
2. The listing input holds one unit of `right_name`.
3. `min_balance > 0` and `price > fee`.
4. No input from the vesting script.
5. A reference input that is a live flow backing the listing:
   - at the vesting script address with no stake part;
   - inline datum with the shape above, naming `right_name`;
   - `end_time` and `recovery_time` equal to the listing's;
   - at least `min_balance` lovelace.
6. `end_time <= recovery_time - claim_window`, and a finite upper validity
   bound before `recovery_time - claim_window`.
7. An output to `seller` with at least `price - fee` plus the listing's ada.
8. An output to the treasury key address with at least `fee`.
9. Nothing minted or burned under the `claim_right` policy.
10. An output holding one unit of `right_name` at a key address whose key
    signed the transaction (the signing receiver). The script does not check
    who funds the purchase; the off-chain `buy` uses one wallet to pay, sign
    and receive.

**What the buyer gets:** the right, in a wallet that signed the purchase; and
from `end_time` until `recovery_time`, a span of at least `claim_window`, its
holder can collect at least `min_balance`. What can be collected before
`end_time` follows the schedule and is not part of the guarantee.

## Deposits

Every output must hold a minimum of ada that grows with its size. Measured at
4310 lovelace per byte (`just -f off-chain/Justfile min-ada`):

| Output | Minimum | Anticipo sends |
|---|---|---|
| Flow | 1.67 to 1.69 ada | at least 2 ada |
| Listing | 1.84 ada | 2.5 ada |
| Claim right | 1.26 ada | 2 ada |
| Seller | 0.97 ada | price - fee + listing deposit |
| Treasury | 0.85 ada | the 1.5 ada fee |

A flow locks at least 2 ada, and a partial claim leaves at least 2 ada in it, so
the last of a flow is collected after `end_time`. The seller gets the listing
deposit back on a sale. The off-chain code lists at no less than the fee plus
1 ada, so the proceeds alone can make an output; on-chain, rule 3 only asks
for a price above the fee.

## Transactions

| Transaction | Signed by | Scripts that run |
|---|---|---|
| Register | anyone | `claim_right` publish |
| Create flow | issuer | `claim_right` mint |
| Claim | holder | vesting spend, `claim_right` withdraw |
| List | holder | none |
| Cancel listing | seller | `sale` spend |
| Buy | buyer | `sale` spend (reads Settings) |
| Launch Settings | operator | Settings mint |
| Pause / unpause (propose, then apply) | operator | Settings spend |
| Recover | issuer, after `recovery_time` | vesting spend |

## Invariants

- A claim right cannot be duplicated.
- A flow pays only to the right its datum names; right X cannot claim flow Y.
- A flow cannot name two rights.
- While a listing stays unspent nobody can claim, so its balance does not
  shrink. The seller may cancel and claim in one transaction.
- A `Buy` and a claim never share a transaction.
- A listing can be bought once.
- Only the seller can withdraw a listing.
- A purchase delivers the right to a signer and never burns it.
- Several flows may name the same right (anyone can add one). The holder can
  claim all of them; a purchase is only promised the one it references.
- The pause stops purchases only. Claiming, listing and cancelling a listing
  never read Settings, so the operator cannot freeze anyone's funds.

## Known limits

- Ada only, fixed price, whole rights.
- Buyers are key wallets: a script cannot receive the right in a purchase.
- A claim is authorized by whoever can spend the output holding the right. A
  custodian of the right can therefore claim.
- `recovery_time` does not close claims: after it, the holder and the issuer
  race for whatever is left.
- The fee and payment checks assume a single deployment of the sale script.
- `claim_window` is a deployment parameter with no on-chain minimum; choose
  it with room to build and confirm a claim on the target network.
- The right is a native token: it can be transferred outside the sale script,
  without the fee and without the purchase guarantee.
- Payment outputs are not tagged, so another protocol's script in the same
  transaction could be satisfied by the same output. Within Anticipo, rule 1
  prevents it.
- The operator can stop all sales at any time, including a purchase already
  signed but not yet on chain.
- The contracts-library is pre-release and not audited.
