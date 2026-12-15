//! Bounty escrow for GitHub issues.
//!
//! A funder locks a fixed amount of a token for one issue. The money can leave
//! the contract in three ways only:
//!
//! 1. `propose` then `finalize`: the releaser proposes a payee, a veto window
//!    passes, and anyone finalizes. The payee must have registered with their
//!    own signature, the amount is the locked amount, and the funder can
//!    `veto` until the window ends.
//! 2. `refund`: back to the funder after the deadline. Anyone may call it.
//! 3. `cancel`: back to the funder, only while no contributor has registered.
//!
//! The releaser is meant to be a key a CI job can use. It never names an
//! amount, it cannot pay an address that did not register itself, and what it
//! proposes can be stopped.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    String, Vec,
};

/// Longest lock a bounty may have, so funds can never be stranded for good.
pub const MAX_LOCK_SECONDS: u64 = 366 * 24 * 60 * 60;
/// Longest veto window a bounty may ask for.
pub const MAX_VETO_SECONDS: u64 = 7 * 24 * 60 * 60;
/// Largest page `list` returns.
pub const MAX_PAGE: u32 = 50;
/// Longest accepted `owner/name` repository string.
pub const MAX_REPO_LEN: u32 = 140;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// No bounty has this id.
    NotFound = 1,
    /// The bounty is not open (a release is pending, or it is settled).
    NotOpen = 2,
    /// Amount must be greater than zero.
    BadAmount = 3,
    /// Deadline must be in the future and at most `MAX_LOCK_SECONDS` away.
    BadDeadline = 4,
    /// The deadline has passed; only `refund` is possible now.
    Expired = 5,
    /// The deadline has not passed yet.
    NotExpired = 6,
    /// A contributor has registered, so the funder can no longer cancel.
    Claimed = 7,
    /// The payee has not registered for this bounty with their own signature.
    NotRegistered = 8,
    /// No release is pending.
    NotProposed = 9,
    /// The veto window is still running.
    TooEarly = 10,
    /// Repository string is empty or too long.
    BadRepo = 11,
    /// Veto window longer than `MAX_VETO_SECONDS`.
    BadWindow = 12,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Open = 0,
    /// A release is pending: it can be vetoed, or finalized once `payable_at` passes.
    Proposed = 1,
    Released = 2,
    Refunded = 3,
    Cancelled = 4,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Bounty {
    pub id: u32,
    /// Paid the money in; gets it back on refund or cancel; may veto.
    pub funder: Address,
    /// May call `propose`. Usually an account a CI key can sign for.
    pub releaser: Address,
    pub token: Address,
    pub amount: i128,
    /// `owner/name` of the GitHub repository.
    pub repo: String,
    pub issue: u32,
    /// Ledger timestamp (seconds) after which an open bounty can only be refunded.
    pub deadline: u64,
    pub created: u64,
    pub status: Status,
    /// Seconds between `propose` and the earliest `finalize`.
    pub veto_window: u64,
    /// How many contributors have registered.
    pub claims: u32,
    /// Payee of the pending or completed release.
    pub payee: Option<Address>,
    /// Pull request recorded by `propose` (0 until then).
    pub pr: u32,
    /// Earliest ledger timestamp for `finalize` (0 unless a release is pending or done).
    pub payable_at: u64,
    /// Ledger timestamp of release, refund or cancel (0 before that).
    pub settled: u64,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Count,
    Bounty(u32),
    Issue(String, u32),
    Claim(u32, Address),
}

#[contractevent(topics = ["bounty", "created"])]
pub struct Created {
    #[topic]
    pub id: u32,
    pub funder: Address,
    pub token: Address,
    pub amount: i128,
    pub repo: String,
    pub issue: u32,
}

#[contractevent(topics = ["bounty", "registered"])]
pub struct Registered {
    #[topic]
    pub id: u32,
    pub contributor: Address,
}

#[contractevent(topics = ["bounty", "proposed"])]
pub struct Proposed {
    #[topic]
    pub id: u32,
    pub payee: Address,
    pub pr: u32,
    pub payable_at: u64,
}

#[contractevent(topics = ["bounty", "vetoed"])]
pub struct Vetoed {
    #[topic]
    pub id: u32,
    pub payee: Address,
}

#[contractevent(topics = ["bounty", "released"])]
pub struct Released {
    #[topic]
    pub id: u32,
    pub to: Address,
    pub amount: i128,
    pub pr: u32,
}

#[contractevent(topics = ["bounty", "refunded"])]
pub struct Refunded {
    #[topic]
    pub id: u32,
    pub to: Address,
    pub amount: i128,
}

#[contractevent(topics = ["bounty", "cancelled"])]
pub struct Cancelled {
    #[topic]
    pub id: u32,
    pub to: Address,
    pub amount: i128,
}

#[contract]
pub struct BountyEscrow;

#[contractimpl]
impl BountyEscrow {
    /// Lock `amount` of `token` for `repo#issue` until `deadline`.
    /// Returns the new bounty id (ids start at 1).
    #[allow(clippy::too_many_arguments)]
    pub fn create(
        env: Env,
        funder: Address,
        releaser: Address,
        token: Address,
        amount: i128,
        repo: String,
        issue: u32,
        deadline: u64,
        veto_window: u64,
    ) -> Result<u32, Error> {
        funder.require_auth();
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        let now = env.ledger().timestamp();
        if deadline <= now || deadline - now > MAX_LOCK_SECONDS {
            return Err(Error::BadDeadline);
        }
        if repo.is_empty() || repo.len() > MAX_REPO_LEN {
            return Err(Error::BadRepo);
        }
        if veto_window > MAX_VETO_SECONDS {
            return Err(Error::BadWindow);
        }

        token::Client::new(&env, &token).transfer(&funder, env.current_contract_address(), &amount);

        let id = Self::count(env.clone()) + 1;
        let bounty = Bounty {
            id,
            funder: funder.clone(),
            releaser,
            token: token.clone(),
            amount,
            repo: repo.clone(),
            issue,
            deadline,
            created: now,
            status: Status::Open,
            veto_window,
            claims: 0,
            payee: None,
            pr: 0,
            payable_at: 0,
            settled: 0,
        };
        save(&env, &bounty);
        env.storage().instance().set(&DataKey::Count, &id);
        let max = env.storage().max_ttl();
        env.storage().instance().extend_ttl(max - 1, max);

        let key = DataKey::Issue(repo.clone(), issue);
        let mut ids: Vec<u32> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(Vec::new(&env));
        ids.push_back(id);
        env.storage().persistent().set(&key, &ids);
        keep_alive(&env, &key);

        Created {
            id,
            funder,
            token,
            amount,
            repo,
            issue,
        }
        .publish(&env);
        Ok(id)
    }

    /// A contributor puts their own address forward as a possible payee.
    ///
    /// Only the address itself can do this, so a release can never be pointed
    /// at an address whose owner did not ask for it. Once anyone has
    /// registered, the funder can no longer cancel before the deadline.
    pub fn register(env: Env, id: u32, contributor: Address) -> Result<(), Error> {
        contributor.require_auth();
        let mut b = load_open(&env, id)?;
        if env.ledger().timestamp() > b.deadline {
            return Err(Error::Expired);
        }
        let key = DataKey::Claim(id, contributor.clone());
        if !env.storage().persistent().has(&key) {
            env.storage().persistent().set(&key, &true);
            b.claims += 1;
            save(&env, &b);
        }
        keep_alive(&env, &key);
        Registered { id, contributor }.publish(&env);
        Ok(())
    }

    /// The releaser names the registered contributor who earned the bounty.
    /// Nothing moves yet: the veto window starts.
    pub fn propose(env: Env, id: u32, payee: Address, pr: u32) -> Result<(), Error> {
        let mut b = load_open(&env, id)?;
        b.releaser.require_auth();
        let now = env.ledger().timestamp();
        if now > b.deadline {
            return Err(Error::Expired);
        }
        if !Self::is_registered(env.clone(), id, payee.clone()) {
            return Err(Error::NotRegistered);
        }
        b.status = Status::Proposed;
        b.payee = Some(payee.clone());
        b.pr = pr;
        b.payable_at = now + b.veto_window;
        save(&env, &b);
        Proposed {
            id,
            payee,
            pr,
            payable_at: b.payable_at,
        }
        .publish(&env);
        Ok(())
    }

    /// The funder stops a pending release. The bounty is open again.
    pub fn veto(env: Env, id: u32) -> Result<(), Error> {
        let mut b = load(&env, id)?;
        if b.status != Status::Proposed {
            return Err(Error::NotProposed);
        }
        b.funder.require_auth();
        let payee = b.payee.take().ok_or(Error::NotProposed)?;
        b.status = Status::Open;
        b.pr = 0;
        b.payable_at = 0;
        save(&env, &b);
        Vetoed { id, payee }.publish(&env);
        Ok(())
    }

    /// Pay a pending release once its veto window has passed. Anyone may call it.
    pub fn finalize(env: Env, id: u32) -> Result<(), Error> {
        let mut b = load(&env, id)?;
        if b.status != Status::Proposed {
            return Err(Error::NotProposed);
        }
        if env.ledger().timestamp() < b.payable_at {
            return Err(Error::TooEarly);
        }
        let to = b.payee.clone().ok_or(Error::NotProposed)?;
        token::Client::new(&env, &b.token).transfer(
            &env.current_contract_address(),
            &to,
            &b.amount,
        );
        b.status = Status::Released;
        b.settled = env.ledger().timestamp();
        save(&env, &b);
        Released {
            id,
            to,
            amount: b.amount,
            pr: b.pr,
        }
        .publish(&env);
        Ok(())
    }

    /// Return an open bounty to the funder after the deadline. Anyone may call it.
    pub fn refund(env: Env, id: u32) -> Result<(), Error> {
        let mut b = load_open(&env, id)?;
        if env.ledger().timestamp() <= b.deadline {
            return Err(Error::NotExpired);
        }
        pay_back(&env, &mut b, Status::Refunded);
        Refunded {
            id,
            to: b.funder,
            amount: b.amount,
        }
        .publish(&env);
        Ok(())
    }

    /// The funder withdraws a bounty that no contributor has registered for.
    pub fn cancel(env: Env, id: u32) -> Result<(), Error> {
        let mut b = load_open(&env, id)?;
        b.funder.require_auth();
        if b.claims > 0 {
            return Err(Error::Claimed);
        }
        pay_back(&env, &mut b, Status::Cancelled);
        Cancelled {
            id,
            to: b.funder,
            amount: b.amount,
        }
        .publish(&env);
        Ok(())
    }

    pub fn get(env: Env, id: u32) -> Result<Bounty, Error> {
        load(&env, id)
    }

    /// Number of bounties ever created; also the highest id.
    pub fn count(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    /// Bounties with ids `start..start+limit` (at most `MAX_PAGE` per call).
    pub fn list(env: Env, start: u32, limit: u32) -> Vec<Bounty> {
        let count = Self::count(env.clone());
        let mut out = Vec::new(&env);
        let mut id = start.max(1);
        let mut left = limit.min(MAX_PAGE);
        while left > 0 && id <= count {
            if let Ok(b) = load(&env, id) {
                out.push_back(b);
            }
            id += 1;
            left -= 1;
        }
        out
    }

    /// Ids of every bounty created for `repo#issue`, oldest first.
    pub fn by_issue(env: Env, repo: String, issue: u32) -> Vec<u32> {
        env.storage()
            .persistent()
            .get(&DataKey::Issue(repo, issue))
            .unwrap_or(Vec::new(&env))
    }

    /// Whether `contributor` has registered for bounty `id`.
    pub fn is_registered(env: Env, id: u32, contributor: Address) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::Claim(id, contributor))
    }
}

fn load(env: &Env, id: u32) -> Result<Bounty, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Bounty(id))
        .ok_or(Error::NotFound)
}

fn load_open(env: &Env, id: u32) -> Result<Bounty, Error> {
    let b = load(env, id)?;
    if b.status != Status::Open {
        return Err(Error::NotOpen);
    }
    Ok(b)
}

fn save(env: &Env, b: &Bounty) {
    let key = DataKey::Bounty(b.id);
    env.storage().persistent().set(&key, b);
    keep_alive(env, &key);
}

fn pay_back(env: &Env, b: &mut Bounty, status: Status) {
    token::Client::new(env, &b.token).transfer(
        &env.current_contract_address(),
        &b.funder,
        &b.amount,
    );
    b.status = status;
    b.settled = env.ledger().timestamp();
    save(env, b);
}

/// Push the entry's expiry out to the network maximum on every write.
fn keep_alive(env: &Env, key: &DataKey) {
    let max = env.storage().max_ttl();
    env.storage().persistent().extend_ttl(key, max - 1, max);
}

#[cfg(test)]
mod test;
