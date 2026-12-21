#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    auth::ContractContext, testutils::Address as _, vec, Bytes, IntoVal, String as SorobanString,
};
use stellar_accounts::smart_account::ContextRuleType;

struct Fixture {
    e: Env,
    client: ProviderPolicyClient<'static>,
    account: Address,
    factory: Address,
    token: Address,
    provider: Address,
    rule: ContextRule,
}

const CAP: i128 = 5_000_000;

fn fixture() -> Fixture {
    let e = Env::default();
    e.mock_all_auths();
    let id = e.register(ProviderPolicy, ());
    let client = ProviderPolicyClient::new(&e, &id);
    let account = Address::generate(&e);
    let factory = Address::generate(&e);
    let token = Address::generate(&e);
    let provider = Address::generate(&e);
    let rule = ContextRule {
        id: 1,
        context_type: ContextRuleType::Default,
        name: SorobanString::from_str(&e, "agent"),
        signers: vec![&e, Signer::Delegated(Address::generate(&e))],
        signer_ids: vec![&e, 0u32],
        policies: vec![&e, id.clone()],
        policy_ids: vec![&e, 0u32],
        valid_until: None,
    };
    client.install(
        &ProviderPolicyParams {
            providers: vec![&e, provider.clone()],
            max_per_channel: CAP,
            token: token.clone(),
            factory: factory.clone(),
        },
        &rule,
        &account,
    );
    // SAFETY of lifetime: the Env outlives the client inside the fixture.
    let client: ProviderPolicyClient<'static> = unsafe { core::mem::transmute(client) };
    Fixture { e, client, account, factory, token, provider, rule }
}

impl Fixture {
    fn signers(&self) -> Vec<Signer> {
        self.rule.signers.clone()
    }

    fn open_ctx(&self, to: &Address, amount: i128, token: &Address, from: &Address, salt: u8) -> Context {
        let e = &self.e;
        Context::Contract(ContractContext {
            contract: self.factory.clone(),
            fn_name: symbol_short!("open"),
            args: vec![
                e,
                BytesN::from_array(e, &[salt; 32]).into_val(e),
                token.into_val(e),
                from.into_val(e),
                BytesN::from_array(e, &[9; 32]).into_val(e),
                to.into_val(e),
                amount.into_val(e),
                100u32.into_val(e),
            ],
        })
    }

    fn ctor_ctx(&self, to: &Address, amount: i128) -> Context {
        let e = &self.e;
        Context::Contract(ContractContext {
            contract: Address::generate(e),
            fn_name: Symbol::new(e, "__constructor"),
            args: vec![
                e,
                self.token.into_val(e),
                self.account.into_val(e),
                BytesN::from_array(e, &[9; 32]).into_val(e),
                to.into_val(e),
                amount.into_val(e),
                100u32.into_val(e),
            ],
        })
    }

    fn transfer_ctx(&self, from: &Address, to: &Address, amount: i128) -> Context {
        let e = &self.e;
        Context::Contract(ContractContext {
            contract: self.token.clone(),
            fn_name: symbol_short!("transfer"),
            args: vec![e, from.into_val(e), to.into_val(e), amount.into_val(e)],
        })
    }

    fn enforce(&self, ctx: Context) {
        self.client.enforce(&ctx, &self.signers(), &self.rule, &self.account);
    }

    fn good_open(&self, amount: i128, salt: u8) {
        self.enforce(self.open_ctx(&self.provider, amount, &self.token, &self.account, salt));
    }

    /// The channel address the policy derives for (account, salt).
    fn expected_channel(&self, salt: u8) -> Address {
        let e = &self.e;
        let s = BytesN::from_array(e, &[salt; 32]);
        let ds: BytesN<32> = e.crypto().sha256(&(self.account.clone(), s).to_xdr(e)).into();
        e.deployer().with_address(self.factory.clone(), ds).deployed_address()
    }
}

#[test]
fn open_to_allowlisted_provider_within_cap_is_allowed() {
    let f = fixture();
    f.good_open(CAP, 1);
    f.good_open(0, 2);
}

#[test]
#[should_panic(expected = "Error(Contract, #4304)")]
fn open_to_provider_outside_allowlist_is_rejected() {
    let f = fixture();
    let stranger = Address::generate(&f.e);
    f.enforce(f.open_ctx(&stranger, 1, &f.token, &f.account, 1));
}

#[test]
#[should_panic(expected = "Error(Contract, #4305)")]
fn open_above_per_channel_cap_is_rejected() {
    let f = fixture();
    f.good_open(CAP + 1, 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #4306)")]
fn open_with_other_token_is_rejected() {
    let f = fixture();
    let other = Address::generate(&f.e);
    f.enforce(f.open_ctx(&f.provider, 1, &other, &f.account, 1));
}

#[test]
#[should_panic(expected = "Error(Contract, #4307)")]
fn open_funded_by_someone_else_is_rejected() {
    let f = fixture();
    let other = Address::generate(&f.e);
    f.enforce(f.open_ctx(&f.provider, 1, &f.token, &other, 1));
}

#[test]
#[should_panic(expected = "Error(Contract, #4311)")]
fn open_on_another_contract_is_rejected() {
    let f = fixture();
    let Context::Contract(mut c) = f.open_ctx(&f.provider, 1, &f.token, &f.account, 1) else { panic!() };
    c.contract = Address::generate(&f.e);
    f.enforce(Context::Contract(c));
}

#[test]
#[should_panic(expected = "Error(Contract, #4312)")]
fn negative_amount_is_rejected() {
    let f = fixture();
    f.good_open(-1, 1);
}

#[test]
fn constructor_checks_match_open_checks() {
    let f = fixture();
    f.enforce(f.ctor_ctx(&f.provider, CAP));
}

#[test]
#[should_panic(expected = "Error(Contract, #4304)")]
fn constructor_to_stranger_is_rejected() {
    let f = fixture();
    let stranger = Address::generate(&f.e);
    f.enforce(f.ctor_ctx(&stranger, 1));
}

#[test]
#[should_panic(expected = "Error(Contract, #4305)")]
fn constructor_over_cap_is_rejected() {
    let f = fixture();
    f.enforce(f.ctor_ctx(&f.provider, CAP + 1));
}

#[test]
fn transfer_is_allowed_only_as_the_deposit_of_an_approved_open() {
    let f = fixture();
    f.good_open(1_000, 7);
    f.enforce(f.transfer_ctx(&f.account, &f.expected_channel(7), 1_000));
}

#[test]
#[should_panic(expected = "Error(Contract, #4308)")]
fn arbitrary_transfer_without_open_is_rejected() {
    let f = fixture();
    let attacker = Address::generate(&f.e);
    f.enforce(f.transfer_ctx(&f.account, &attacker, 1));
}

#[test]
#[should_panic(expected = "Error(Contract, #4308)")]
fn transfer_to_a_different_recipient_after_open_is_rejected() {
    let f = fixture();
    f.good_open(1_000, 7);
    let attacker = Address::generate(&f.e);
    f.enforce(f.transfer_ctx(&f.account, &attacker, 1_000));
}

#[test]
#[should_panic(expected = "Error(Contract, #4308)")]
fn transfer_of_a_different_amount_after_open_is_rejected() {
    let f = fixture();
    f.good_open(1_000, 7);
    f.enforce(f.transfer_ctx(&f.account, &f.expected_channel(7), 1_001));
}

#[test]
#[should_panic(expected = "Error(Contract, #4308)")]
fn approved_deposit_cannot_be_replayed() {
    let f = fixture();
    f.good_open(1_000, 7);
    let ch = f.expected_channel(7);
    f.enforce(f.transfer_ctx(&f.account, &ch, 1_000));
    f.enforce(f.transfer_ctx(&f.account, &ch, 1_000));
}

#[test]
#[should_panic(expected = "Error(Contract, #4311)")]
fn transfer_of_another_token_is_rejected() {
    let f = fixture();
    f.good_open(1_000, 7);
    let Context::Contract(mut c) = f.transfer_ctx(&f.account, &f.expected_channel(7), 1_000) else { panic!() };
    c.contract = Address::generate(&f.e);
    f.enforce(Context::Contract(c));
}

#[test]
#[should_panic(expected = "Error(Contract, #4303)")]
fn other_functions_are_rejected() {
    let f = fixture();
    let ctx = Context::Contract(ContractContext {
        contract: f.factory.clone(),
        fn_name: symbol_short!("set_wasm"),
        args: vec![&f.e, Bytes::new(&f.e).into_val(&f.e)],
    });
    f.enforce(ctx);
}

#[test]
#[should_panic(expected = "Error(Contract, #4302)")]
fn enforce_without_authenticated_signers_is_rejected() {
    let f = fixture();
    let ctx = f.open_ctx(&f.provider, 1, &f.token, &f.account, 1);
    f.client.enforce(&ctx, &Vec::new(&f.e), &f.rule, &f.account);
}

#[test]
#[should_panic(expected = "Error(Contract, #4300)")]
fn enforce_on_an_uninstalled_rule_is_rejected() {
    let f = fixture();
    let mut other = f.rule.clone();
    other.id = 99;
    let ctx = f.open_ctx(&f.provider, 1, &f.token, &f.account, 1);
    f.client.enforce(&ctx, &f.signers(), &other, &f.account);
}

#[test]
#[should_panic(expected = "Error(Contract, #4301)")]
fn installing_twice_is_rejected() {
    let f = fixture();
    f.client.install(
        &ProviderPolicyParams {
            providers: Vec::new(&f.e),
            max_per_channel: 1,
            token: f.token.clone(),
            factory: f.factory.clone(),
        },
        &f.rule,
        &f.account,
    );
}

#[test]
fn allowlist_and_cap_can_be_updated_by_the_account() {
    let f = fixture();
    let newcomer = Address::generate(&f.e);
    f.client.set_providers(&f.rule.id, &f.account, &vec![&f.e, f.provider.clone(), newcomer.clone()]);
    f.enforce(f.open_ctx(&newcomer, 1, &f.token, &f.account, 1));
    f.client.set_max_per_channel(&f.rule.id, &f.account, &10);
    assert_eq!(f.client.get_config(&f.rule.id, &f.account).max_per_channel, 10);
}

#[test]
#[should_panic(expected = "Error(Contract, #4310)")]
fn too_many_providers_is_rejected() {
    let f = fixture();
    let mut list = Vec::new(&f.e);
    for _ in 0..21 {
        list.push_back(Address::generate(&f.e));
    }
    f.client.set_providers(&f.rule.id, &f.account, &list);
}
