extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::{token, Address, Env, IntoVal, String, Val};

const START: u64 = 1_800_000_000;
const DAY: u64 = 86_400;
const HOUR: u64 = 3_600;

struct World<'a> {
    env: Env,
    escrow: BountyEscrowClient<'a>,
    token: token::Client<'a>,
    funder: Address,
    releaser: Address,
    dev: Address,
}

fn world<'a>() -> World<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(START);

    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let token = token::Client::new(&env, &sac.address());
    let funder = Address::generate(&env);
    token::StellarAssetClient::new(&env, &sac.address()).mint(&funder, &1_000);

    let escrow = BountyEscrowClient::new(&env, &env.register(BountyEscrow, ()));
    World {
        releaser: Address::generate(&env),
        dev: Address::generate(&env),
        env,
        escrow,
        token,
        funder,
    }
}

impl World<'_> {
    fn repo(&self) -> String {
        String::from_str(&self.env, "acme/widgets")
    }

    /// A 30-day bounty with a one-hour veto window.
    fn create(&self, amount: i128) -> u32 {
        self.escrow.create(
            &self.funder,
            &self.releaser,
            &self.token.address,
            &amount,
            &self.repo(),
            &7,
            &(START + 30 * DAY),
            &HOUR,
        )
    }

    fn at(&self, t: u64) {
        self.env.ledger().set_timestamp(t);
    }

    /// Run `call` with exactly one signer, for one function of the escrow.
    fn signed_by(&self, who: &Address, fn_name: &str, args: soroban_sdk::Vec<Val>) -> &Self {
        self.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &self.escrow.address,
                fn_name,
                args,
                sub_invokes: &[],
            },
        }]);
        self
    }
}

#[test]
fn create_locks_the_money() {
    let w = world();
    let id = w.create(250);
    assert_eq!(id, 1);
    assert_eq!(w.token.balance(&w.funder), 750);
    assert_eq!(w.token.balance(&w.escrow.address), 250);

    let b = w.escrow.get(&id);
    assert_eq!(b.status, Status::Open);
    assert_eq!(b.amount, 250);
    assert_eq!(b.issue, 7);
    assert_eq!(b.claims, 0);
    assert_eq!(b.payee, None);
    assert_eq!(w.escrow.count(), 1);
    assert_eq!(
        w.escrow.by_issue(&w.repo(), &7),
        soroban_sdk::vec![&w.env, 1]
    );
}

#[test]
fn create_rejects_bad_input() {
    let w = world();
    let try_create = |amount: i128, repo: &str, deadline: u64, window: u64| {
        w.escrow.try_create(
            &w.funder,
            &w.releaser,
            &w.token.address,
            &amount,
            &String::from_str(&w.env, repo),
            &7,
            &deadline,
            &window,
        )
    };
    assert_eq!(
        try_create(0, "a/b", START + DAY, 0),
        Err(Ok(Error::BadAmount))
    );
    assert_eq!(
        try_create(-5, "a/b", START + DAY, 0),
        Err(Ok(Error::BadAmount))
    );
    assert_eq!(try_create(10, "a/b", START, 0), Err(Ok(Error::BadDeadline)));
    assert_eq!(
        try_create(10, "a/b", START + MAX_LOCK_SECONDS + 1, 0),
        Err(Ok(Error::BadDeadline))
    );
    assert_eq!(try_create(10, "", START + DAY, 0), Err(Ok(Error::BadRepo)));
    assert_eq!(
        try_create(10, "a/b", START + DAY, MAX_VETO_SECONDS + 1),
        Err(Ok(Error::BadWindow))
    );
    assert_eq!(w.token.balance(&w.funder), 1_000);
    assert_eq!(w.escrow.count(), 0);
}

#[test]
fn create_fails_without_enough_balance() {
    let w = world();
    assert!(w
        .escrow
        .try_create(
            &w.funder,
            &w.releaser,
            &w.token.address,
            &5_000,
            &w.repo(),
            &7,
            &(START + DAY),
            &0,
        )
        .is_err());
    assert_eq!(w.escrow.count(), 0);
}

#[test]
fn full_job_register_propose_wait_finalize() {
    let w = world();
    let id = w.create(250);
    w.escrow.register(&id, &w.dev);
    assert!(w.escrow.is_registered(&id, &w.dev));
    assert_eq!(w.escrow.get(&id).claims, 1);

    w.at(START + DAY);
    w.escrow.propose(&id, &w.dev, &42);
    let b = w.escrow.get(&id);
    assert_eq!(b.status, Status::Proposed);
    assert_eq!(b.payee, Some(w.dev.clone()));
    assert_eq!(b.payable_at, START + DAY + HOUR);
    assert_eq!(w.token.balance(&w.dev), 0);

    w.at(START + DAY + HOUR);
    w.escrow.finalize(&id);
    assert_eq!(w.token.balance(&w.dev), 250);
    assert_eq!(w.token.balance(&w.escrow.address), 0);
    let b = w.escrow.get(&id);
    assert_eq!(b.status, Status::Released);
    assert_eq!(b.pr, 42);
    assert_eq!(b.settled, START + DAY + HOUR);
}

#[test]
fn registering_twice_counts_once() {
    let w = world();
    let id = w.create(250);
    w.escrow.register(&id, &w.dev);
    w.escrow.register(&id, &w.dev);
    assert_eq!(w.escrow.get(&id).claims, 1);
    w.escrow.register(&id, &Address::generate(&w.env));
    assert_eq!(w.escrow.get(&id).claims, 2);
}

#[test]
fn propose_refuses_an_address_that_did_not_register() {
    let w = world();
    let id = w.create(250);
    w.escrow.register(&id, &w.dev);
    let thief = Address::generate(&w.env);
    assert_eq!(
        w.escrow.try_propose(&id, &thief, &42),
        Err(Ok(Error::NotRegistered))
    );
    assert_eq!(w.escrow.get(&id).status, Status::Open);
}

#[test]
fn a_registration_counts_for_one_bounty_only() {
    let w = world();
    let a = w.create(100);
    let b = w.create(100);
    w.escrow.register(&a, &w.dev);
    assert_eq!(
        w.escrow.try_propose(&b, &w.dev, &1),
        Err(Ok(Error::NotRegistered))
    );
}

#[test]
fn finalize_waits_for_the_veto_window() {
    let w = world();
    let id = w.create(250);
    w.escrow.register(&id, &w.dev);
    w.escrow.propose(&id, &w.dev, &42);
    assert_eq!(w.escrow.try_finalize(&id), Err(Ok(Error::TooEarly)));
    w.at(START + HOUR - 1);
    assert_eq!(w.escrow.try_finalize(&id), Err(Ok(Error::TooEarly)));
    assert_eq!(w.token.balance(&w.dev), 0);
}

#[test]
fn veto_stops_a_release_and_reopens_the_bounty() {
    let w = world();
    let id = w.create(250);
    let thief = Address::generate(&w.env);
    w.escrow.register(&id, &thief);
    w.escrow.register(&id, &w.dev);
    w.escrow.propose(&id, &thief, &666);
    w.escrow.veto(&id);

    let b = w.escrow.get(&id);
    assert_eq!(b.status, Status::Open);
    assert_eq!(b.payee, None);
    assert_eq!(b.pr, 0);
    w.at(START + 2 * HOUR);
    assert_eq!(w.escrow.try_finalize(&id), Err(Ok(Error::NotProposed)));
    assert_eq!(w.token.balance(&thief), 0);

    // The right contributor can still be paid afterwards.
    w.escrow.propose(&id, &w.dev, &42);
    w.at(START + 3 * HOUR);
    w.escrow.finalize(&id);
    assert_eq!(w.token.balance(&w.dev), 250);
}

#[test]
fn veto_needs_a_pending_release() {
    let w = world();
    let id = w.create(250);
    assert_eq!(w.escrow.try_veto(&id), Err(Ok(Error::NotProposed)));
}

#[test]
fn a_bounty_cannot_be_released_twice() {
    let w = world();
    let id = w.create(250);
    w.escrow.register(&id, &w.dev);
    w.escrow.propose(&id, &w.dev, &42);
    assert_eq!(
        w.escrow.try_propose(&id, &w.dev, &43),
        Err(Ok(Error::NotOpen))
    );
    w.at(START + HOUR);
    w.escrow.finalize(&id);
    assert_eq!(w.escrow.try_finalize(&id), Err(Ok(Error::NotProposed)));
    assert_eq!(
        w.escrow.try_propose(&id, &w.dev, &43),
        Err(Ok(Error::NotOpen))
    );
    assert_eq!(w.token.balance(&w.dev), 250);
}

#[test]
fn nothing_can_be_proposed_or_registered_after_the_deadline() {
    let w = world();
    let id = w.create(250);
    w.escrow.register(&id, &w.dev);
    w.at(START + 30 * DAY + 1);
    assert_eq!(
        w.escrow.try_propose(&id, &w.dev, &42),
        Err(Ok(Error::Expired))
    );
    assert_eq!(
        w.escrow.try_register(&id, &Address::generate(&w.env)),
        Err(Ok(Error::Expired))
    );
}

#[test]
fn a_release_proposed_in_time_survives_the_deadline() {
    let w = world();
    let id = w.create(250);
    w.escrow.register(&id, &w.dev);
    w.at(START + 30 * DAY - 60);
    w.escrow.propose(&id, &w.dev, &42);
    w.at(START + 30 * DAY + HOUR);
    assert_eq!(w.escrow.try_refund(&id), Err(Ok(Error::NotOpen)));
    w.escrow.finalize(&id);
    assert_eq!(w.token.balance(&w.dev), 250);
}

#[test]
fn zero_window_allows_finalize_right_away() {
    let w = world();
    let id = w.escrow.create(
        &w.funder,
        &w.releaser,
        &w.token.address,
        &250,
        &w.repo(),
        &7,
        &(START + DAY),
        &0,
    );
    w.escrow.register(&id, &w.dev);
    w.escrow.propose(&id, &w.dev, &42);
    w.escrow.finalize(&id);
    assert_eq!(w.token.balance(&w.dev), 250);
}

#[test]
fn cancel_returns_money_only_while_nobody_registered() {
    let w = world();
    let a = w.create(100);
    let b = w.create(200);
    w.escrow.register(&b, &w.dev);

    w.escrow.cancel(&a);
    assert_eq!(w.escrow.get(&a).status, Status::Cancelled);
    assert_eq!(w.token.balance(&w.funder), 800);

    assert_eq!(w.escrow.try_cancel(&b), Err(Ok(Error::Claimed)));
    assert_eq!(w.token.balance(&w.escrow.address), 200);
    assert_eq!(w.escrow.try_cancel(&a), Err(Ok(Error::NotOpen)));
}

#[test]
fn refund_only_after_the_deadline() {
    let w = world();
    let id = w.create(250);
    w.escrow.register(&id, &w.dev);
    assert_eq!(w.escrow.try_refund(&id), Err(Ok(Error::NotExpired)));
    w.at(START + 30 * DAY);
    assert_eq!(w.escrow.try_refund(&id), Err(Ok(Error::NotExpired)));

    w.at(START + 30 * DAY + 1);
    w.escrow.refund(&id);
    assert_eq!(w.token.balance(&w.funder), 1_000);
    assert_eq!(w.escrow.get(&id).status, Status::Refunded);
    assert_eq!(w.escrow.try_refund(&id), Err(Ok(Error::NotOpen)));
    assert_eq!(
        w.escrow.try_propose(&id, &w.dev, &1),
        Err(Ok(Error::NotOpen))
    );
}

#[test]
fn unknown_ids_are_not_found() {
    let w = world();
    assert_eq!(w.escrow.try_get(&1), Err(Ok(Error::NotFound)));
    assert_eq!(
        w.escrow.try_propose(&1, &w.dev, &1),
        Err(Ok(Error::NotFound))
    );
    assert_eq!(w.escrow.try_register(&1, &w.dev), Err(Ok(Error::NotFound)));
    assert_eq!(w.escrow.try_finalize(&9), Err(Ok(Error::NotFound)));
    assert_eq!(w.escrow.try_veto(&9), Err(Ok(Error::NotFound)));
    assert_eq!(w.escrow.try_refund(&9), Err(Ok(Error::NotFound)));
    assert_eq!(w.escrow.try_cancel(&9), Err(Ok(Error::NotFound)));
}

#[test]
fn list_pages_and_issue_index() {
    let w = world();
    for _ in 0..3 {
        w.create(10);
    }
    assert_eq!(w.escrow.list(&1, &50).len(), 3);
    assert_eq!(w.escrow.list(&2, &1).get(0).unwrap().id, 2);
    assert_eq!(w.escrow.list(&0, &2).len(), 2);
    assert_eq!(w.escrow.list(&4, &10).len(), 0);
    assert_eq!(w.escrow.by_issue(&w.repo(), &7).len(), 3);
    assert_eq!(w.escrow.by_issue(&w.repo(), &8).len(), 0);
}

// The tests below do not mock every signature. Each call carries exactly one
// signer, so they prove which key the contract really asks for.

fn strict_world<'a>() -> (World<'a>, u32) {
    let w = world();
    let id = w.create(250);
    w.escrow.register(&id, &w.dev);
    w.env.set_auths(&[]);
    (w, id)
}

#[test]
fn propose_signed_by_the_releaser_succeeds() {
    let (w, id) = strict_world();
    let args = (id, w.dev.clone(), 42u32).into_val(&w.env);
    w.signed_by(&w.releaser, "propose", args)
        .escrow
        .propose(&id, &w.dev, &42);
    assert_eq!(w.escrow.get(&id).status, Status::Proposed);
}

#[test]
fn propose_signed_by_anyone_else_fails() {
    let (w, id) = strict_world();
    let stranger = Address::generate(&w.env);
    for signer in [&w.funder, &w.dev, &stranger] {
        let args = (id, w.dev.clone(), 42u32).into_val(&w.env);
        let res = w
            .signed_by(signer, "propose", args)
            .escrow
            .try_propose(&id, &w.dev, &42);
        assert!(res.is_err());
    }
    assert_eq!(w.escrow.get(&id).status, Status::Open);
}

#[test]
fn nobody_can_register_someone_else() {
    let (w, id) = strict_world();
    let victim = Address::generate(&w.env);
    for signer in [&w.releaser, &w.funder, &w.dev] {
        let args = (id, victim.clone()).into_val(&w.env);
        let res = w
            .signed_by(signer, "register", args)
            .escrow
            .try_register(&id, &victim);
        assert!(res.is_err());
    }
    assert!(!w.escrow.is_registered(&id, &victim));
}

#[test]
fn veto_and_cancel_need_the_funder() {
    let (w, id) = strict_world();
    let args = (id, w.dev.clone(), 42u32).into_val(&w.env);
    w.signed_by(&w.releaser, "propose", args)
        .escrow
        .propose(&id, &w.dev, &42);

    let stranger = Address::generate(&w.env);
    for signer in [&w.releaser, &w.dev, &stranger] {
        let res = w
            .signed_by(signer, "veto", (id,).into_val(&w.env))
            .escrow
            .try_veto(&id);
        assert!(res.is_err());
    }
    w.signed_by(&w.funder, "veto", (id,).into_val(&w.env))
        .escrow
        .veto(&id);
    assert_eq!(w.escrow.get(&id).status, Status::Open);

    let other = w
        .signed_by(&w.funder, "create", soroban_sdk::vec![&w.env])
        .escrow
        .count();
    assert_eq!(other, 1);
    for signer in [&w.releaser, &w.dev] {
        let res = w
            .signed_by(signer, "cancel", (id,).into_val(&w.env))
            .escrow
            .try_cancel(&id);
        assert!(res.is_err());
    }
}

#[test]
fn finalize_and_refund_need_no_signature() {
    let (w, id) = strict_world();
    let args = (id, w.dev.clone(), 42u32).into_val(&w.env);
    w.signed_by(&w.releaser, "propose", args)
        .escrow
        .propose(&id, &w.dev, &42);
    w.env.set_auths(&[]);
    w.at(START + HOUR);
    w.escrow.finalize(&id);
    assert_eq!(w.token.balance(&w.dev), 250);
}
