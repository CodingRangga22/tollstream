//! # Provider policy
//!
//! An OpenZeppelin smart-account `Policy` that limits what an agent signer may do with a
//! one-way payment channel factory:
//!
//! * `factory.open(...)`: the recipient (`to`) must be on an allowlist, the token must be the
//!   configured one, the funder must be the smart account itself and the deposit must not
//!   exceed `max_per_channel`.
//! * `channel.__constructor(...)`: the same checks, because the constructor's `top_up`
//!   authorises the account again for a channel address that does not exist yet.
//! * `token.transfer(...)`: only the single deposit that a just-approved `open` implies, to the
//!   channel address that `open` will deploy (derived from the factory, funder and salt), for
//!   exactly the approved amount. Any other transfer is rejected.
//!
//! Everything else is rejected. Attach it to three rules of the smart account: `CallContract(factory)`,
//! `CallContract(token)` (next to a spending-limit policy) and `Default` (for the constructor context).
//!
//! > Unaudited. Testnet only.
#![no_std]

use soroban_sdk::{
    auth::Context, contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short,
    xdr::ToXdr, Address, BytesN, Env, Symbol, TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

pub const MAX_PROVIDERS: u32 = 20;
const PENDING_TTL_LEDGERS: u32 = 100;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProviderPolicyParams {
    /// Recipients the agent may open channels with.
    pub providers: Vec<Address>,
    /// Largest deposit allowed in one channel, in token base units.
    pub max_per_channel: i128,
    /// The only token the agent may deposit.
    pub token: Address,
    /// The channel factory whose `open` is allowed.
    pub factory: Address,
}

#[contracttype]
enum Key {
    /// (smart account, context rule id) -> ProviderPolicyParams
    Config(Address, u32),
    /// smart account -> Pending (temporary storage)
    Pending(Address),
}

#[contracttype]
#[derive(Clone)]
struct Pending {
    channel: Address,
    amount: i128,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PolicyError {
    NotInstalled = 4300,
    AlreadyInstalled = 4301,
    NoSigner = 4302,
    FunctionNotAllowed = 4303,
    ProviderNotAllowed = 4304,
    OverCap = 4305,
    WrongToken = 4306,
    WrongFunder = 4307,
    NoMatchingOpen = 4308,
    BadArguments = 4309,
    TooManyProviders = 4310,
    WrongTarget = 4311,
    NegativeAmount = 4312,
}

#[contract]
pub struct ProviderPolicy;

fn load(e: &Env, account: &Address, rule_id: u32) -> ProviderPolicyParams {
    e.storage()
        .persistent()
        .get(&Key::Config(account.clone(), rule_id))
        .unwrap_or_else(|| panic_with_error!(e, PolicyError::NotInstalled))
}

fn arg<T: TryFromVal<Env, soroban_sdk::Val>>(e: &Env, args: &Vec<soroban_sdk::Val>, i: u32) -> T {
    let v = args.get(i).unwrap_or_else(|| panic_with_error!(e, PolicyError::BadArguments));
    T::try_from_val(e, &v).unwrap_or_else(|_| panic_with_error!(e, PolicyError::BadArguments))
}

/// Shared by `open` and `__constructor`: returns the validated amount.
fn check_deposit(
    e: &Env,
    cfg: &ProviderPolicyParams,
    account: &Address,
    token: &Address,
    from: &Address,
    to: &Address,
    amount: i128,
) {
    if amount < 0 {
        panic_with_error!(e, PolicyError::NegativeAmount);
    }
    if token != &cfg.token {
        panic_with_error!(e, PolicyError::WrongToken);
    }
    if from != account {
        panic_with_error!(e, PolicyError::WrongFunder);
    }
    if !cfg.providers.contains(to) {
        panic_with_error!(e, PolicyError::ProviderNotAllowed);
    }
    if amount > cfg.max_per_channel {
        panic_with_error!(e, PolicyError::OverCap);
    }
}

#[contractimpl]
impl Policy for ProviderPolicy {
    type AccountParams = ProviderPolicyParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        if authenticated_signers.is_empty() {
            panic_with_error!(e, PolicyError::NoSigner);
        }
        let cfg = load(e, &smart_account, context_rule.id);
        let Context::Contract(c) = context else {
            panic_with_error!(e, PolicyError::FunctionNotAllowed);
        };

        if c.fn_name == symbol_short!("open") {
            if c.contract != cfg.factory {
                panic_with_error!(e, PolicyError::WrongTarget);
            }
            // open(salt, token, from, commitment_key, to, amount, refund_waiting_period)
            let salt: BytesN<32> = arg(e, &c.args, 0);
            let token: Address = arg(e, &c.args, 1);
            let from: Address = arg(e, &c.args, 2);
            let to: Address = arg(e, &c.args, 4);
            let amount: i128 = arg(e, &c.args, 5);
            check_deposit(e, &cfg, &smart_account, &token, &from, &to, amount);

            // The factory deploys the channel with salt = sha256(xdr((from, salt))).
            let deployment_salt: BytesN<32> = e.crypto().sha256(&(from.clone(), salt).to_xdr(e)).into();
            let channel = e.deployer().with_address(cfg.factory.clone(), deployment_salt).deployed_address();
            let key = Key::Pending(smart_account.clone());
            e.storage().temporary().set(&key, &Pending { channel, amount });
            e.storage().temporary().extend_ttl(&key, PENDING_TTL_LEDGERS, PENDING_TTL_LEDGERS);
        } else if c.fn_name == Symbol::new(e, "__constructor") {
            // __constructor(token, from, commitment_key, to, amount, refund_waiting_period)
            let token: Address = arg(e, &c.args, 0);
            let from: Address = arg(e, &c.args, 1);
            let to: Address = arg(e, &c.args, 3);
            let amount: i128 = arg(e, &c.args, 4);
            check_deposit(e, &cfg, &smart_account, &token, &from, &to, amount);
        } else if c.fn_name == symbol_short!("transfer") {
            if c.contract != cfg.token {
                panic_with_error!(e, PolicyError::WrongTarget);
            }
            // transfer(from, to, amount): must be the deposit that a just-approved open implies.
            let from: Address = arg(e, &c.args, 0);
            let to: Address = arg(e, &c.args, 1);
            let amount: i128 = arg(e, &c.args, 2);
            let key = Key::Pending(smart_account.clone());
            let pending: Pending = e
                .storage()
                .temporary()
                .get(&key)
                .unwrap_or_else(|| panic_with_error!(e, PolicyError::NoMatchingOpen));
            if from != smart_account || to != pending.channel || amount != pending.amount {
                panic_with_error!(e, PolicyError::NoMatchingOpen);
            }
            e.storage().temporary().remove(&key);
        } else {
            panic_with_error!(e, PolicyError::FunctionNotAllowed);
        }
    }

    fn install(e: &Env, install_params: Self::AccountParams, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if install_params.providers.len() > MAX_PROVIDERS {
            panic_with_error!(e, PolicyError::TooManyProviders);
        }
        if install_params.max_per_channel < 0 {
            panic_with_error!(e, PolicyError::NegativeAmount);
        }
        let key = Key::Config(smart_account, context_rule.id);
        if e.storage().persistent().has(&key) {
            panic_with_error!(e, PolicyError::AlreadyInstalled);
        }
        e.storage().persistent().set(&key, &install_params);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = Key::Config(smart_account, context_rule.id);
        if !e.storage().persistent().has(&key) {
            panic_with_error!(e, PolicyError::NotInstalled);
        }
        e.storage().persistent().remove(&key);
    }
}

#[contractimpl]
impl ProviderPolicy {
    /// Current configuration of a rule.
    pub fn get_config(e: &Env, context_rule_id: u32, smart_account: Address) -> ProviderPolicyParams {
        load(e, &smart_account, context_rule_id)
    }

    /// Replace the allowlist. Authorised by the smart account (call it through `execute`).
    pub fn set_providers(e: &Env, context_rule_id: u32, smart_account: Address, providers: Vec<Address>) {
        smart_account.require_auth();
        if providers.len() > MAX_PROVIDERS {
            panic_with_error!(e, PolicyError::TooManyProviders);
        }
        let mut cfg = load(e, &smart_account, context_rule_id);
        cfg.providers = providers;
        e.storage().persistent().set(&Key::Config(smart_account, context_rule_id), &cfg);
    }

    /// Change the per-channel deposit cap. Authorised by the smart account.
    pub fn set_max_per_channel(e: &Env, context_rule_id: u32, smart_account: Address, max_per_channel: i128) {
        smart_account.require_auth();
        if max_per_channel < 0 {
            panic_with_error!(e, PolicyError::NegativeAmount);
        }
        let mut cfg = load(e, &smart_account, context_rule_id);
        cfg.max_per_channel = max_per_channel;
        e.storage().persistent().set(&Key::Config(smart_account, context_rule_id), &cfg);
    }
}

#[cfg(test)]
mod test;
