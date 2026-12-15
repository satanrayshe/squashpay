//! Bounty escrow for GitHub issues.
//!
//! A funder locks a fixed amount of any Stellar token for one issue. The money
//! can then leave the contract in exactly three ways:
//!
//! 1. `release`: to the contributor who was assigned on-chain, signed by the
//!    bounty's releaser (the key a CI job holds). The releaser cannot choose
//!    the destination or the amount.
//! 2. `refund`: back to the funder once the deadline has passed. Anyone may
//!    call it.
//! 3. `cancel`: back to the funder, only while nobody is assigned.
//!
//! Roles are per bounty, so one deployed contract serves any number of
//! repositories and funders.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    String, Vec,
};

/// Longest lock a bounty may have, so funds can never be stranded for good.
pub const MAX_LOCK_SECONDS: u64 = 366 * 24 * 60 * 60;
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
    /// The bounty was already released, refunded or cancelled.
    NotOpen = 2,
    /// Amount must be greater than zero.
    BadAmount = 3,
    /// Deadline must be in the future and at most `MAX_LOCK_SECONDS` away.
    BadDeadline = 4,
    /// The deadline has passed; only `refund` is possible now.
    Expired = 5,
    /// The deadline has not passed yet.
    NotExpired = 6,
    /// A contributor is already assigned.
    Assigned = 7,
    /// Nobody is assigned, so there is nobody to pay.
    NotAssigned = 8,
    /// The caller does not hold the role this action needs.
    NotAllowed = 9,
    /// Repository string is empty or too long.
    BadRepo = 10,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Open = 0,
    Released = 1,
    Refunded = 2,
    Cancelled = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Bounty {
    pub id: u32,
    /// Paid the money in; gets it back on refund or cancel.
    pub funder: Address,
    /// May call `release`. Usually a key held by a CI job.
    pub releaser: Address,
    pub token: Address,
    pub amount: i128,
    /// `owner/name` of the GitHub repository.
    pub repo: String,
    pub issue: u32,
    /// Ledger timestamp (seconds) after which the bounty can only be refunded.
    pub deadline: u64,
    pub created: u64,
    pub status: Status,
    /// When true the releaser may also assign; when false only the funder may.
    pub auto_assign: bool,
    /// The only address `release` can pay.
    pub assignee: Option<Address>,
    /// Pull request recorded at release (0 until then).
    pub pr: u32,
    /// Ledger timestamp of release, refund or cancel (0 while open).
    pub settled: u64,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Count,
    Bounty(u32),
    Issue(String, u32),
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

#[contractevent(topics = ["bounty", "assigned"])]
pub struct AssignedEvent {
    #[topic]
    pub id: u32,
    pub assignee: Address,
}

#[contractevent(topics = ["bounty", "unassigned"])]
pub struct Unassigned {
    #[topic]
    pub id: u32,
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

#[contractevent(topics = ["bounty", "releaser"])]
pub struct ReleaserChanged {
    #[topic]
    pub id: u32,
    pub releaser: Address,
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
        auto_assign: bool,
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

        token::Client::new(&env, &token).transfer(
            &funder,
            env.current_contract_address(),
            &amount,
        );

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
            auto_assign,
            assignee: None,
            pr: 0,
            settled: 0,
        };
        save(&env, &bounty);
        env.storage().instance().set(&DataKey::Count, &id);
        keep_instance_alive(&env);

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

    /// Bind the bounty to the one address `release` may pay.
    ///
    /// `by` must be the funder, or the releaser when the bounty was created
    /// with `auto_assign`. Once set, the funder can no longer cancel, and the
    /// assignment can only be cleared by the assignee (`unassign`) or by the
    /// deadline passing.
    pub fn assign(env: Env, id: u32, by: Address, contributor: Address) -> Result<(), Error> {
        by.require_auth();
        let mut b = load_open(&env, id)?;
        if !(by == b.funder || (b.auto_assign && by == b.releaser)) {
            return Err(Error::NotAllowed);
        }
        if env.ledger().timestamp() > b.deadline {
            return Err(Error::Expired);
        }
        if b.assignee.is_some() {
            return Err(Error::Assigned);
        }
        b.assignee = Some(contributor.clone());
        save(&env, &b);
        AssignedEvent {
            id,
            assignee: contributor,
        }
        .publish(&env);
        Ok(())
    }

    /// The assignee gives the bounty up (wrong address, or dropping the work).
    pub fn unassign(env: Env, id: u32) -> Result<(), Error> {
        let mut b = load_open(&env, id)?;
        let assignee = b.assignee.clone().ok_or(Error::NotAssigned)?;
        assignee.require_auth();
        b.assignee = None;
        save(&env, &b);
        Unassigned { id }.publish(&env);
        Ok(())
    }

    /// Pay the full amount to the assignee and record the pull request.
    ///
    /// Signed by the releaser. It takes no destination and no amount, so a
    /// leaked releaser key can do nothing except pay the assigned contributor
    /// what was already promised.
    pub fn release(env: Env, id: u32, pr: u32) -> Result<(), Error> {
        let mut b = load_open(&env, id)?;
        b.releaser.require_auth();
        if env.ledger().timestamp() > b.deadline {
            return Err(Error::Expired);
        }
        let to = b.assignee.clone().ok_or(Error::NotAssigned)?;
        token::Client::new(&env, &b.token).transfer(
            &env.current_contract_address(),
            &to,
            &b.amount,
        );
        b.status = Status::Released;
        b.pr = pr;
        b.settled = env.ledger().timestamp();
        save(&env, &b);
        Released {
            id,
            to,
            amount: b.amount,
            pr,
        }
        .publish(&env);
        Ok(())
    }

    /// Return the money to the funder after the deadline. Anyone may call it.
    pub fn refund(env: Env, id: u32) -> Result<(), Error> {
        let mut b = load_open(&env, id)?;
        if env.ledger().timestamp() <= b.deadline {
            return Err(Error::NotExpired);
        }
        token::Client::new(&env, &b.token).transfer(
            &env.current_contract_address(),
            &b.funder,
            &b.amount,
        );
        b.status = Status::Refunded;
        b.settled = env.ledger().timestamp();
        save(&env, &b);
        Refunded {
            id,
            to: b.funder,
            amount: b.amount,
        }
        .publish(&env);
        Ok(())
    }

    /// The funder withdraws a bounty nobody is assigned to.
    pub fn cancel(env: Env, id: u32) -> Result<(), Error> {
        let mut b = load_open(&env, id)?;
        b.funder.require_auth();
        if b.assignee.is_some() {
            return Err(Error::Assigned);
        }
        token::Client::new(&env, &b.token).transfer(
            &env.current_contract_address(),
            &b.funder,
            &b.amount,
        );
        b.status = Status::Cancelled;
        b.settled = env.ledger().timestamp();
        save(&env, &b);
        Cancelled {
            id,
            to: b.funder,
            amount: b.amount,
        }
        .publish(&env);
        Ok(())
    }

    /// The funder replaces the releaser key (for example after a CI secret leak).
    pub fn set_releaser(env: Env, id: u32, releaser: Address) -> Result<(), Error> {
        let mut b = load_open(&env, id)?;
        b.funder.require_auth();
        b.releaser = releaser.clone();
        save(&env, &b);
        ReleaserChanged { id, releaser }.publish(&env);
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

/// Push the entry's expiry out to the network maximum on every write.
fn keep_alive(env: &Env, key: &DataKey) {
    let max = env.storage().max_ttl();
    env.storage().persistent().extend_ttl(key, max - 1, max);
}

fn keep_instance_alive(env: &Env) {
    let max = env.storage().max_ttl();
    env.storage().instance().extend_ttl(max - 1, max);
}

#[cfg(test)]
mod test;
