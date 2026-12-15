extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::{token, Address, Env, IntoVal, String};

const START: u64 = 1_800_000_000;
const DAY: u64 = 86_400;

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

    fn create(&self, amount: i128, auto_assign: bool) -> u32 {
        self.escrow.create(
            &self.funder,
            &self.releaser,
            &self.token.address,
            &amount,
            &self.repo(),
            &7,
            &(START + 30 * DAY),
            &auto_assign,
        )
    }
}

#[test]
fn create_locks_the_money() {
    let w = world();
    let id = w.create(250, false);
    assert_eq!(id, 1);
    assert_eq!(w.token.balance(&w.funder), 750);
    assert_eq!(w.token.balance(&w.escrow.address), 250);

    let b = w.escrow.get(&id);
    assert_eq!(b.status, Status::Open);
    assert_eq!(b.amount, 250);
    assert_eq!(b.issue, 7);
    assert_eq!(b.assignee, None);
    assert_eq!(w.escrow.count(), 1);
    assert_eq!(
        w.escrow.by_issue(&w.repo(), &7),
        soroban_sdk::vec![&w.env, 1]
    );
}

#[test]
fn create_rejects_bad_input() {
    let w = world();
    let try_create = |amount: i128, repo: &str, deadline: u64| {
        w.escrow.try_create(
            &w.funder,
            &w.releaser,
            &w.token.address,
            &amount,
            &String::from_str(&w.env, repo),
            &7,
            &deadline,
            &false,
        )
    };
    assert_eq!(try_create(0, "a/b", START + DAY), Err(Ok(Error::BadAmount)));
    assert_eq!(
        try_create(-5, "a/b", START + DAY),
        Err(Ok(Error::BadAmount))
    );
    assert_eq!(try_create(10, "a/b", START), Err(Ok(Error::BadDeadline)));
    assert_eq!(
        try_create(10, "a/b", START + MAX_LOCK_SECONDS + 1),
        Err(Ok(Error::BadDeadline))
    );
    assert_eq!(try_create(10, "", START + DAY), Err(Ok(Error::BadRepo)));
    // Nothing moved.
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
            &false,
        )
        .is_err());
    assert_eq!(w.escrow.count(), 0);
}

#[test]
fn full_job_assign_then_release_pays_the_assignee() {
    let w = world();
    let id = w.create(250, false);
    w.escrow.assign(&id, &w.funder, &w.dev);
    w.escrow.release(&id, &42);

    assert_eq!(w.token.balance(&w.dev), 250);
    assert_eq!(w.token.balance(&w.escrow.address), 0);
    let b = w.escrow.get(&id);
    assert_eq!(b.status, Status::Released);
    assert_eq!(b.pr, 42);
    assert_eq!(b.settled, START);
}

#[test]
fn release_needs_an_assignee() {
    let w = world();
    let id = w.create(250, false);
    assert_eq!(w.escrow.try_release(&id, &42), Err(Ok(Error::NotAssigned)));
    assert_eq!(w.token.balance(&w.escrow.address), 250);
}

#[test]
fn release_cannot_happen_twice() {
    let w = world();
    let id = w.create(250, false);
    w.escrow.assign(&id, &w.funder, &w.dev);
    w.escrow.release(&id, &42);
    assert_eq!(w.escrow.try_release(&id, &43), Err(Ok(Error::NotOpen)));
    assert_eq!(w.token.balance(&w.dev), 250);
}

#[test]
fn release_is_refused_after_the_deadline() {
    let w = world();
    let id = w.create(250, false);
    w.escrow.assign(&id, &w.funder, &w.dev);
    w.env.ledger().set_timestamp(START + 30 * DAY + 1);
    assert_eq!(w.escrow.try_release(&id, &42), Err(Ok(Error::Expired)));
}

#[test]
fn releaser_cannot_assign_in_locked_mode() {
    let w = world();
    let id = w.create(250, false);
    let thief = Address::generate(&w.env);
    assert_eq!(
        w.escrow.try_assign(&id, &w.releaser, &thief),
        Err(Ok(Error::NotAllowed))
    );
    assert_eq!(
        w.escrow.try_assign(&id, &thief, &thief),
        Err(Ok(Error::NotAllowed))
    );
}

#[test]
fn releaser_can_assign_in_auto_mode() {
    let w = world();
    let id = w.create(250, true);
    w.escrow.assign(&id, &w.releaser, &w.dev);
    assert_eq!(w.escrow.get(&id).assignee, Some(w.dev.clone()));
}

#[test]
fn assignment_cannot_be_overwritten() {
    let w = world();
    let id = w.create(250, true);
    w.escrow.assign(&id, &w.funder, &w.dev);
    let other = Address::generate(&w.env);
    assert_eq!(
        w.escrow.try_assign(&id, &w.funder, &other),
        Err(Ok(Error::Assigned))
    );
    assert_eq!(
        w.escrow.try_assign(&id, &w.releaser, &other),
        Err(Ok(Error::Assigned))
    );
}

#[test]
fn assignee_can_step_down_and_be_replaced() {
    let w = world();
    let id = w.create(250, false);
    w.escrow.assign(&id, &w.funder, &w.dev);
    w.escrow.unassign(&id);
    assert_eq!(w.escrow.get(&id).assignee, None);
    let other = Address::generate(&w.env);
    w.escrow.assign(&id, &w.funder, &other);
    w.escrow.release(&id, &9);
    assert_eq!(w.token.balance(&other), 250);
    assert_eq!(w.token.balance(&w.dev), 0);
}

#[test]
fn unassign_needs_an_assignee() {
    let w = world();
    let id = w.create(250, false);
    assert_eq!(w.escrow.try_unassign(&id), Err(Ok(Error::NotAssigned)));
}

#[test]
fn cancel_returns_money_only_while_unassigned() {
    let w = world();
    let a = w.create(100, false);
    let b = w.create(200, false);
    w.escrow.assign(&b, &w.funder, &w.dev);

    w.escrow.cancel(&a);
    assert_eq!(w.escrow.get(&a).status, Status::Cancelled);
    assert_eq!(w.token.balance(&w.funder), 800);

    assert_eq!(w.escrow.try_cancel(&b), Err(Ok(Error::Assigned)));
    assert_eq!(w.token.balance(&w.escrow.address), 200);
    assert_eq!(w.escrow.try_cancel(&a), Err(Ok(Error::NotOpen)));
}

#[test]
fn refund_only_after_the_deadline() {
    let w = world();
    let id = w.create(250, false);
    w.escrow.assign(&id, &w.funder, &w.dev);
    assert_eq!(w.escrow.try_refund(&id), Err(Ok(Error::NotExpired)));
    w.env.ledger().set_timestamp(START + 30 * DAY);
    assert_eq!(w.escrow.try_refund(&id), Err(Ok(Error::NotExpired)));

    w.env.ledger().set_timestamp(START + 30 * DAY + 1);
    w.escrow.refund(&id);
    assert_eq!(w.token.balance(&w.funder), 1_000);
    assert_eq!(w.escrow.get(&id).status, Status::Refunded);
    assert_eq!(w.escrow.try_refund(&id), Err(Ok(Error::NotOpen)));
    assert_eq!(w.escrow.try_release(&id, &1), Err(Ok(Error::NotOpen)));
}

#[test]
fn assign_is_refused_after_the_deadline() {
    let w = world();
    let id = w.create(250, false);
    w.env.ledger().set_timestamp(START + 30 * DAY + 1);
    assert_eq!(
        w.escrow.try_assign(&id, &w.funder, &w.dev),
        Err(Ok(Error::Expired))
    );
}

#[test]
fn funder_can_rotate_the_releaser() {
    let w = world();
    let id = w.create(250, false);
    let fresh = Address::generate(&w.env);
    w.escrow.set_releaser(&id, &fresh);
    assert_eq!(w.escrow.get(&id).releaser, fresh);
}

#[test]
fn unknown_ids_are_not_found() {
    let w = world();
    assert_eq!(w.escrow.try_get(&1), Err(Ok(Error::NotFound)));
    assert_eq!(w.escrow.try_release(&1, &1), Err(Ok(Error::NotFound)));
    assert_eq!(w.escrow.try_refund(&9), Err(Ok(Error::NotFound)));
    assert_eq!(w.escrow.try_cancel(&9), Err(Ok(Error::NotFound)));
}

#[test]
fn list_pages_and_issue_index() {
    let w = world();
    for _ in 0..3 {
        w.create(10, false);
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
    let id = w.create(250, false);
    w.escrow.assign(&id, &w.funder, &w.dev);
    w.env.set_auths(&[]);
    (w, id)
}

#[test]
fn release_signed_by_the_releaser_succeeds() {
    let (w, id) = strict_world();
    w.escrow
        .mock_auths(&[MockAuth {
            address: &w.releaser,
            invoke: &MockAuthInvoke {
                contract: &w.escrow.address,
                fn_name: "release",
                args: (id, 42u32).into_val(&w.env),
                sub_invokes: &[],
            },
        }])
        .release(&id, &42);
    assert_eq!(w.token.balance(&w.dev), 250);
}

#[test]
fn release_signed_by_anyone_else_fails() {
    let (w, id) = strict_world();
    for signer in [&w.funder, &w.dev, &Address::generate(&w.env)] {
        let res = w
            .escrow
            .mock_auths(&[MockAuth {
                address: signer,
                invoke: &MockAuthInvoke {
                    contract: &w.escrow.address,
                    fn_name: "release",
                    args: (id, 42u32).into_val(&w.env),
                    sub_invokes: &[],
                },
            }])
            .try_release(&id, &42);
        assert!(res.is_err());
    }
    assert_eq!(w.token.balance(&w.escrow.address), 250);
}

#[test]
fn cancel_signed_by_the_releaser_fails() {
    let w = world();
    let id = w.create(250, false);
    w.env.set_auths(&[]);
    let res = w
        .escrow
        .mock_auths(&[MockAuth {
            address: &w.releaser,
            invoke: &MockAuthInvoke {
                contract: &w.escrow.address,
                fn_name: "cancel",
                args: (id,).into_val(&w.env),
                sub_invokes: &[],
            },
        }])
        .try_cancel(&id);
    assert!(res.is_err());
    assert_eq!(w.token.balance(&w.escrow.address), 250);
}

#[test]
fn rotating_the_releaser_locks_the_old_key_out() {
    let w = world();
    let id = w.create(250, false);
    w.escrow.assign(&id, &w.funder, &w.dev);
    let fresh = Address::generate(&w.env);
    w.escrow.set_releaser(&id, &fresh);
    w.env.set_auths(&[]);
    let res = w
        .escrow
        .mock_auths(&[MockAuth {
            address: &w.releaser,
            invoke: &MockAuthInvoke {
                contract: &w.escrow.address,
                fn_name: "release",
                args: (id, 1u32).into_val(&w.env),
                sub_invokes: &[],
            },
        }])
        .try_release(&id, &1);
    assert!(res.is_err());
    assert_eq!(w.token.balance(&w.dev), 0);
}
