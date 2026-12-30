use aiken/collection/list
use aiken/fuzz
use aiken/interval.{Finite}
use aiken/primitive/bytearray.{from_int_big_endian, length}
use body
use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{
  AlwaysAbstain, Certificate, DelegateCredential, DelegateVote,
  RegisterAndDelegateCredential, RegisterCredential, UnregisterCredential,
}
use cardano/governance.{NicePoll, ProposalProcedure}
use cardano/script_context.{ScriptContext}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}
use pool.{
  Action, Close, Closed, Collect, Config, Credit, Funding, Pay, Pledge, Returned,
  State, Submit, Submitted,
}

fn output_state(tx: Transaction, id: PolicyId, cfg: Config) -> State {
  expect [o] = transaction.find_script_outputs(tx.outputs, id)
  expect o.address == address.from_script(id)
  expect o.reference_script == None
  expect InlineDatum(d) = o.datum
  expect state: State = d
  expect
    o.value == assets.merge(
      assets.from_asset(id, #"", 1),
      assets.from_lovelace(pool.locked(state, cfg.reserve)),
    )
  state
}

fn before(tx: Transaction, t: Int) -> Bool {
  let upper = tx.validity_range.upper_bound
  expect Finite(n) = upper.bound_type
  n < t || n == t && !upper.is_inclusive
}

fn from(tx: Transaction, t: Int) -> Bool {
  expect Finite(n) = tx.validity_range.lower_bound.bound_type
  n >= t
}

fn only_script(tx: Transaction, ref: OutputReference) -> PolicyId {
  expect [input] =
    list.filter(
      tx.inputs,
      fn(i) {
        when i.output.address.payment_credential is {
          Script(_) -> True
          _ -> False
        }
      },
    )
  expect Script(id) = input.output.address.payment_credential
  expect input.output_reference == ref
  expect assets.quantity_of(input.output.value, id, #"") == 1
  id
}

// The token exists once, and only ever at the script. Spending it runs spend.
fn spends_state(tx: Transaction, id: PolicyId) -> Bool {
  list.any(
    tx.inputs,
    fn(i) {
      i.output.address == address.from_script(id) && assets.quantity_of(
        i.output.value,
        id,
        #"",
      ) == 1
    },
  )
}

fn opens(tx: Transaction, id: PolicyId, cfg: Config) -> Bool {
  expect tx.proposal_procedures == [] && tx.withdrawals == []
  expect list.any(tx.inputs, fn(i) { i.output_reference == cfg.seed })
  expect [RegisterCredential { credential, .. }] = tx.certificates
  expect credential == Script(id)
  expect cfg.target >= cfg.minimum && cfg.minimum > 0 && cfg.reserve > 0
  expect cfg.earliest_return > cfg.cutoff
  expect length(cfg.commitment) == 32 && length(cfg.anchor_hash) == 32
  expect length(cfg.url) >= 24 && length(cfg.url) <= 128
  // An address the ledger cannot pay would lock the reserve.
  expect length(cfg.opener_key) == 28
  expect cfg.opener_stake == #"" || length(cfg.opener_stake) == 28
  expect before(tx, cfg.cutoff)
  output_state(tx, id, cfg) == pool.initial
}

// The end of a campaign. Nobody is owed anything, so the reserve goes back to
// the opener. Anyone may do it. The registration deposit stays with the caller.
fn closes(tx: Transaction, old: State, id: PolicyId, cfg: Config) -> Bool {
  expect old.credits == []
  expect old.stage == Closed || old.stage == Funding && from(tx, cfg.cutoff)
  expect tx.mint == assets.from_asset(id, #"", -1)
  expect tx.proposal_procedures == []
  expect [UnregisterCredential { credential, .. }] = tx.certificates
  expect credential == Script(id)
  // The ledger wants the return account empty. What arrived there after the
  // collection leaves with the reserve.
  let late =
    when tx.withdrawals is {
      [] -> 0
      [Pair(account, balance)] -> {
        expect account == Script(id)
        balance
      }
      _ -> fail
    }
  expect transaction.find_script_outputs(tx.outputs, id) == []
  expect [o, ..] = tx.outputs
  let coin = assets.lovelace_of(o.value)
  let opener =
    pool.payout(
      Credit { key: cfg.opener_key, stake: cfg.opener_stake, amount: 0 },
    )
  and {
    o.address == opener,
    coin >= cfg.reserve + old.excess + late,
    o.value == assets.from_lovelace(coin),
    o.datum == NoDatum,
    o.reference_script == None,
  }
}

fn advances(
  tx: Transaction,
  old: State,
  action: Action,
  id: PolicyId,
  cfg: Config,
) -> Bool {
  let next = output_state(tx, id, cfg)
  expect assets.is_zero(tx.mint) && tx.certificates == []
  expect action == Collect || tx.withdrawals == []
  expect tx.proposal_procedures == [] || old.stage == Funding
  when action is {
    Pledge(c) -> {
      expect tx.proposal_procedures == [] && before(tx, cfg.cutoff)
      next == pool.pledge(old, c, cfg, tx.extra_signatories)
    }
    Submit { ttl, collateral, loss, back } -> {
      expect before(tx, cfg.cutoff)
      expect old.stage == Funding && pool.total(old.credits) == cfg.target
      expect
        next == State { ..old, stage: Submitted, integrity: next.integrity }
      expect
        tx.proposal_procedures == [
          ProposalProcedure {
            deposit: cfg.target,
            return_address: Script(id),
            governance_action: NicePoll,
          },
        ]
      body.matches(tx, id, cfg, next, ttl, collateral, loss, back)
    }
    Collect -> {
      expect old.stage == Submitted && from(tx, cfg.earliest_return)
      expect [Pair(account, balance)] = tx.withdrawals
      expect account == Script(id) && balance >= cfg.target
      expect next.excess >= balance - cfg.target
      next == State { ..old, stage: Returned, excess: next.excess }
    }
    Close -> fail
    Pay(keys) -> {
      expect tx.proposal_procedures == []
      expect old.stage == Returned || from(tx, cfg.cutoff)
      expect next.excess >= old.excess
      expect [head, ..outputs] = tx.outputs
      expect head.address == address.from_script(id)
      let count = list.length(keys)
      // The last output is change. Never count it toward principal, even
      // if the fee payer is one of the credited keys.
      expect list.length(outputs) == count + 1
      next == pool.pay(
        State { ..old, excess: next.excess },
        keys,
        list.take(outputs, count),
      )
    }
  }
}

fn certifies(certificate: Certificate, tx: Transaction) -> Bool {
  when certificate is {
    // Minting runs opens, burning runs closes. Neither can be left out.
    RegisterCredential { credential: Script(id), .. } ->
      tx.mint == assets.from_asset(id, #"", 1)
    UnregisterCredential { credential: Script(id), .. } ->
      tx.mint == assets.from_asset(id, #"", -1)
    _ -> False
  }
}

validator campaign(cfg: Config) {
  mint(_redeemer: Data, id: PolicyId, tx: Transaction) {
    if tx.mint == assets.from_asset(id, #"", -1) {
      spends_state(tx, id)
    } else {
      expect tx.mint == assets.from_asset(id, #"", 1)
      opens(tx, id, cfg)
    }
  }

  spend(
    datum: Option<State>,
    action: Action,
    ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(old) = datum
    let id = only_script(tx, ref)
    if action == Close {
      closes(tx, old, id, cfg)
    } else {
      advances(tx, old, action, id, cfg)
    }
  }

  withdraw(_redeemer: Data, credential: Credential, tx: Transaction) {
    expect Script(id) = credential
    // Spending the unique authenticated state also runs spend. Collect keeps
    // the whole balance at the script. Close sends a late one to the opener.
    spends_state(tx, id)
  }

  publish(_redeemer: Data, certificate: Certificate, tx: Transaction) {
    certifies(certificate, tx)
  }

  else(_: ScriptContext) {
    fail
  }
}

// Two different state tokens must never count the same payout twice.
fn state_input(i: Int) -> Input {
  let id = from_int_big_endian(i, 28)
  Input {
    output_reference: OutputReference {
      transaction_id: from_int_big_endian(i, 32),
      output_index: 0,
    },
    output: Output {
      address: address.from_script(id),
      value: assets.from_asset(id, #"", 1),
      datum: InlineDatum(pool.initial),
      reference_script: None,
    },
  }
}

test campaign_id_is_input_policy(i via fuzz.int_between(0, 4294967295)) {
  let a = state_input(i)
  only_script(
    Transaction { ..transaction.placeholder, inputs: [a] },
    a.output_reference,
  ) == from_int_big_endian(i, 28)
}

test mixed_campaigns_rejected(i via fuzz.int_between(0, 4294967295)) fail {
  let a = state_input(i)
  let b = state_input(i + 1)
  only_script(
    Transaction { ..transaction.placeholder, inputs: [a, b] },
    a.output_reference,
  ) == from_int_big_endian(i, 28)
}

test unthreaded_spend_rejected(i via fuzz.int_between(0, 4294967295)) fail {
  let a = state_input(i)
  let b = state_input(i + 1)
  let forged =
    Input { ..a, output: Output { ..a.output, value: b.output.value } }
  only_script(
    Transaction { ..transaction.placeholder, inputs: [forged] },
    a.output_reference,
  ) == from_int_big_endian(i, 28)
}

test validity_boundaries(t via fuzz.int_between(1, 4000000000000)) {
  let tx = transaction.placeholder
  and {
    before(Transaction { ..tx, validity_range: interval.entirely_before(t) }, t),
    !before(Transaction { ..tx, validity_range: interval.before(t) }, t),
    !before(
      Transaction { ..tx, validity_range: interval.entirely_before(t + 1) },
      t,
    ),
    from(Transaction { ..tx, validity_range: interval.after(t) }, t),
    !from(Transaction { ..tx, validity_range: interval.after(t - 1) }, t),
  }
}

// Closing. One value is changed at a time from a transaction that is accepted.
fn closing(
  reserve: Int,
  excess: Int,
  late: Int,
) -> (Transaction, State, PolicyId, Config) {
  let id = from_int_big_endian(7, 28)
  let cfg =
    Config {
      seed: OutputReference { transaction_id: #"", output_index: 0 },
      commitment: #"",
      cutoff: 1000,
      earliest_return: 2000,
      target: 100,
      reserve,
      minimum: 1,
      url: #"",
      anchor_hash: #"",
      opener_key: from_int_big_endian(1, 28),
      opener_stake: from_int_big_endian(2, 28),
    }
  let opener =
    pool.payout(
      Credit { key: cfg.opener_key, stake: cfg.opener_stake, amount: 0 },
    )
  let tx =
    Transaction {
      ..transaction.placeholder,
      outputs: [
        Output {
          address: opener,
          value: assets.from_lovelace(reserve + excess + late),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: assets.from_asset(id, #"", -1),
      certificates: [
        UnregisterCredential { credential: Script(id), refund: Never },
      ],
      withdrawals: if late == 0 {
        []
      } else {
        [Pair(Script(id), late)]
      },
      validity_range: interval.after(1000),
    }
  (tx, State { ..pool.initial, stage: Closed, excess: excess }, id, cfg)
}

fn amounts() {
  fuzz.tuple3(
    fuzz.int_between(1, 100000000),
    fuzz.int_between(0, 100000000),
    fuzz.int_between(0, 100000000),
  )
}

test close_returns_the_reserve(sample via amounts()) {
  let (reserve, excess, late) = sample
  let (tx, old, id, cfg) = closing(reserve, excess, late)
  closes(tx, old, id, cfg)
}

test close_of_an_empty_campaign_after_the_cutoff(sample via amounts()) {
  let (reserve, _, late) = sample
  let (tx, _, id, cfg) = closing(reserve, 0, late)
  closes(tx, pool.initial, id, cfg)
}

test close_of_an_empty_campaign_before_the_cutoff_rejected(
  sample via amounts(),
) fail {
  let (reserve, _, late) = sample
  let (tx, _, id, cfg) = closing(reserve, 0, late)
  closes(
    Transaction { ..tx, validity_range: interval.after(999) },
    pool.initial,
    id,
    cfg,
  )
}

test close_while_someone_is_owed_rejected(
  n via fuzz.int_between(1, 100000000),
) fail {
  let (tx, old, id, cfg) = closing(n, 0, 0)
  let owed = Credit { key: from_int_big_endian(3, 28), stake: #"", amount: n }
  closes(tx, State { ..old, credits: [owed] }, id, cfg)
}

test close_keeping_one_lovelace_rejected(sample via amounts()) fail {
  let (reserve, excess, late) = sample
  let (tx, old, id, cfg) = closing(reserve, excess, late)
  expect [o] = tx.outputs
  let short = assets.from_lovelace(assets.lovelace_of(o.value) - 1)
  closes(
    Transaction { ..tx, outputs: [Output { ..o, value: short }] },
    old,
    id,
    cfg,
  )
}

test close_to_someone_else_rejected(n via fuzz.int_between(3, 4294967295)) fail {
  let (tx, old, id, cfg) = closing(5, 0, 0)
  expect [o] = tx.outputs
  let thief =
    pool.payout(
      Credit { key: from_int_big_endian(n, 28), stake: #"", amount: 0 },
    )
  closes(
    Transaction { ..tx, outputs: [Output { ..o, address: thief }] },
    old,
    id,
    cfg,
  )
}

test close_with_another_stake_part_rejected(
  n via fuzz.int_between(3, 4294967295),
) fail {
  let (tx, old, id, cfg) = closing(5, 0, 0)
  expect [o] = tx.outputs
  let mangled =
    pool.payout(
      Credit {
        key: cfg.opener_key,
        stake: from_int_big_endian(n, 28),
        amount: 0,
      },
    )
  closes(
    Transaction { ..tx, outputs: [Output { ..o, address: mangled }] },
    old,
    id,
    cfg,
  )
}

test close_leaving_something_at_the_script_rejected(
  n via fuzz.int_between(1, 100000000),
) fail {
  let (tx, old, id, cfg) = closing(n, 0, 0)
  expect [o] = tx.outputs
  closes(
    Transaction {
      ..tx,
      outputs: [o, Output { ..o, address: address.from_script(id) }],
    },
    old,
    id,
    cfg,
  )
}

test close_without_burning_rejected(n via fuzz.int_between(-3, 1)) fail {
  // -1 is the one accepted quantity.
  let quantity =
    if n == -1 {
      0
    } else {
      n
    }
  let (tx, old, id, cfg) = closing(5, 0, 0)
  closes(
    Transaction { ..tx, mint: assets.from_asset(id, #"", quantity) },
    old,
    id,
    cfg,
  )
}

// The certificate alone proves nothing. It needs the mint or the burn, which
// run the checks above.
test certificates_need_the_token(n via fuzz.int_between(-3, 3)) {
  let id = from_int_big_endian(7, 28)
  let tx =
    Transaction {
      ..transaction.placeholder,
      mint: assets.from_asset(id, #"", n),
    }
  let register = RegisterCredential { credential: Script(id), deposit: Never }
  let unregister =
    UnregisterCredential { credential: Script(id), refund: Never }
  and {
    certifies(register, tx) == ( n == 1 ),
    certifies(unregister, tx) == ( n == -1 ),
    !certifies(
      DelegateCredential {
        credential: Script(id),
        delegate: DelegateVote { delegate_representative: AlwaysAbstain },
      },
      tx,
    ),
    !certifies(
      RegisterAndDelegateCredential {
        credential: Script(id),
        delegate: DelegateVote { delegate_representative: AlwaysAbstain },
        deposit: 2000000,
      },
      tx,
    ),
  }
}
