//! Chainmind on-chain program.
//!
//! Guarantees (see README "Security model"):
//! * Agent rules are written once by `CreateAgent`. There is no instruction that rewrites them.
//! * The agent bank (`vault`) and the reward pool (`reward`) are PDAs without private keys.
//!   There is no "withdraw to address" instruction. Lamports/tokens leave them only via:
//!   - `Swap` through a whitelisted DEX program (Jupiter v6, pump.fun, PumpSwap) with
//!     balance checks before/after the CPI (spent <= amount_in, received >= min_out, no other
//!     account of the authority loses funds);
//!   - `SettleProfit` (vault -> reward, only profit above the high-water mark, fixed bps; for coin
//!     traders and wins-burn agents also a fixed bps share to the $CHAINMIND buyback pool, an address
//!     derived in the program);
//!   - `PayoutHolders` (reward -> holders of the agent coin, each capped by its pro-rata share);
//!   - `Burn` (agent coin bought back into the reward pool is burned).
//!   - `PayGas` (vault -> the config executor, at most `MAX_GAS_PER_TX` lamports, only as the single
//!     top-level PayGas of a transaction that also carries a `Swap` of the same agent: the network fee
//!     of that trade, nothing without a trade).
//! * Anyone can top up the bank: send SOL to the agent `inbox` PDA and call `SweepInbox`.



mod state;


use pinocchio::{
    cpi::{invoke_signed, invoke_signed_with_slice, Seed, Signer},
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    sysvars::{clock::Clock, instructions::Instructions, rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};
use pinocchio_system::instructions::{CreateAccount, Transfer};
use state::*;

pinocchio::entrypoint!(process_instruction);

// ---------------------------------------------------------------- constants
pub const SYSTEM_PROGRAM: Address = Address::new_from_array([0u8; 32]);
pub const TOKEN_PROGRAM: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_PROGRAM: Address = Address::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const ATA_PROGRAM: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const WSOL_MINT: Address = Address::from_str_const("So11111111111111111111111111111111111111112");
pub const BPF_UPGRADEABLE_LOADER: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
/// Whitelisted swap programs. Funds of an agent can only flow through these.
pub const JUPITER_V6: Address = Address::from_str_const("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
pub const PUMP: Address = Address::from_str_const("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
pub const PUMP_AMM: Address = Address::from_str_const("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
/// $CHAINMIND mint. The platform share of coin-trader profit goes to the reward pool of the agent whose id
/// is this mint (the $CHAINMIND trader: burn mode, its pool only buys back and burns $CHAINMIND).
pub const PLATFORM_TOKEN_MINT: Address = Address::from_str_const("A3NcMiNvYR5JUz64J1WBhLFYS59roh7cS9zhyTttpump");

// ---------------------------------------------------------------- errors
#[repr(u32)]
#[derive(Clone, Copy)]
pub enum CmError {
    InvalidInstruction = 6000,
    NotAdmin = 6001,
    NotExecutor = 6002,
    Paused = 6003,
    BadConfig = 6004,
    BadAgent = 6005,
    BadPda = 6006,
    BadMode = 6007,
    BadRules = 6008,
    BadParams = 6009,
    NotWhitelisted = 6010,
    BadTokenAccount = 6011,
    TradeTooLarge = 6012,
    SpentTooMuch = 6013,
    ReceivedTooLittle = 6014,
    ForeignBalanceDecreased = 6015,
    OverShare = 6016,
    DuplicateHolder = 6017,
    NothingToDo = 6018,
    InsufficientNative = 6019,
    Math = 6020,
    BadProgramData = 6021,
    AlreadyInitialized = 6022,
    GasTooHigh = 6023,
    GasWithoutSwap = 6024,
}
impl From<CmError> for ProgramError {
    fn from(e: CmError) -> Self {
        ProgramError::Custom(e as u32)
    }
}
macro_rules! req {
    ($cond:expr, $err:expr) => {
        if !($cond) {
            return Err($err.into());
        }
    };
}

// ---------------------------------------------------------------- instructions
pub mod ix {
    pub const INIT_CONFIG: u8 = 0;
    pub const SET_EXECUTOR: u8 = 1;
    pub const SET_PAUSED: u8 = 2;
    pub const SET_ADMIN: u8 = 3;
    pub const CREATE_AGENT: u8 = 4;
    pub const SWEEP_INBOX: u8 = 5;
    pub const ENSURE_ATA: u8 = 6;
    pub const WRAP: u8 = 7;
    pub const CLOSE_TOKEN_ACCOUNT: u8 = 8;
    pub const SWAP: u8 = 9;
    pub const SETTLE_PROFIT: u8 = 10;
    pub const PAYOUT_HOLDERS: u8 = 11;
    pub const BURN: u8 = 12;
    pub const LOG_DECISIONS: u8 = 13;
    pub const PAY_GAS: u8 = 14;
}

/// Hard cap of the network fee one trade may refund to the executor from the agent bank (lamports).
/// A swap tx costs 5 000 base + up to 600 000 CU x 20 000 micro-lamports = 17 000; not configurable on purpose.
pub const MAX_GAS_PER_TX: u64 = 20_000;

pub fn process_instruction(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let (&tag, rest) = data.split_first().ok_or(CmError::InvalidInstruction)?;
    match tag {
        ix::INIT_CONFIG => init_config(program_id, accounts, rest),
        ix::SET_EXECUTOR | ix::SET_ADMIN => set_key(program_id, accounts, tag),
        ix::SET_PAUSED => set_paused(program_id, accounts, rest),
        ix::CREATE_AGENT => create_agent(program_id, accounts, rest),
        ix::SWEEP_INBOX => sweep_inbox(program_id, accounts),
        ix::ENSURE_ATA => ensure_ata(program_id, accounts, rest),
        ix::WRAP => wrap(program_id, accounts, rest),
        ix::CLOSE_TOKEN_ACCOUNT => close_token_account(program_id, accounts, rest),
        ix::SWAP => swap(program_id, accounts, rest),
        ix::SETTLE_PROFIT => settle_profit(program_id, accounts),
        ix::PAYOUT_HOLDERS => payout_holders(program_id, accounts, rest),
        ix::BURN => burn(program_id, accounts),
        ix::LOG_DECISIONS => log_decisions(program_id, accounts, rest),
        ix::PAY_GAS => pay_gas(program_id, accounts, rest),
        _ => Err(CmError::InvalidInstruction.into()),
    }
}

// ---------------------------------------------------------------- helpers
fn acc(accounts: &[AccountView], i: usize) -> Result<AccountView, ProgramError> {
    accounts.get(i).copied().ok_or(ProgramError::NotEnoughAccountKeys)
}

fn sha256(vals: &[&[u8]]) -> [u8; 32] {
    let mut out = [0u8; 32];
    #[cfg(target_os = "solana")]
    unsafe {
        pinocchio::syscalls::sol_sha256(vals as *const _ as *const u8, vals.len() as u64, out.as_mut_ptr());
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = vals;
        unimplemented!("sha256 is only available on-chain");
    }
    out
}

fn pda_check(expected: &AccountView, seeds: &[&[u8]], program_id: &Address) -> ProgramResult {
    let a = Address::create_program_address(seeds, program_id).map_err(|_| CmError::BadPda)?;
    req!(&a == expected.address(), CmError::BadPda);
    Ok(())
}

struct Config {
    admin: Address,
    executor: Address,
    paused: bool,
}

fn load_config(program_id: &Address, cfg: &AccountView) -> Result<Config, ProgramError> {
    req!(cfg.owned_by(program_id), CmError::BadConfig);
    let d = cfg.try_borrow()?;
    req!(d.len() == CONFIG_LEN && d[0] == CONFIG_DISC, CmError::BadConfig);
    pda_check(cfg, &[SEED_CONFIG, &[d[CFG_BUMP]]], program_id)?;
    Ok(Config { admin: rd_addr(&d, CFG_ADMIN), executor: rd_addr(&d, CFG_EXECUTOR), paused: d[CFG_PAUSED] != 0 })
}

fn require_executor(program_id: &Address, cfg: &AccountView, executor: &AccountView, check_pause: bool) -> ProgramResult {
    let c = load_config(program_id, cfg)?;
    req!(executor.is_signer() && executor.address() == &c.executor, CmError::NotExecutor);
    if check_pause {
        req!(!c.paused, CmError::Paused);
    }
    Ok(())
}

/// Snapshot of the immutable part of an agent needed by instructions.
struct Agent {
    mode: u8,
    vault_bump: u8,
    inbox_bump: u8,
    reward_bump: u8,
    mint: Address,
    max_trade_lamports: u64,
    max_trade_bps: u16,
    profit_bps: u16,
    platform_fee_bps: u16,
    flags: u8,
}

fn load_agent(program_id: &Address, agent: &AccountView) -> Result<Agent, ProgramError> {
    req!(agent.owned_by(program_id), CmError::BadAgent);
    let d = agent.try_borrow()?;
    req!(d.len() >= AGENT_HEADER_LEN && d[A_DISC] == AGENT_DISC, CmError::BadAgent);
    Ok(Agent {
        mode: d[A_MODE],
        vault_bump: d[A_VAULT_BUMP],
        inbox_bump: d[A_INBOX_BUMP],
        reward_bump: d[A_REWARD_BUMP],
        mint: rd_addr(&d, A_MINT),
        max_trade_lamports: rd_u64(&d, A_MAX_TRADE_LAMPORTS),
        max_trade_bps: rd_u16(&d, A_MAX_TRADE_BPS),
        profit_bps: rd_u16(&d, A_PROFIT_BPS),
        platform_fee_bps: rd_u16(&d, A_PLATFORM_FEE_BPS),
        flags: d[A_FLAGS],
    })
}

const SRC_VAULT: u8 = 0;
const SRC_REWARD: u8 = 1;

/// Returns (seed, bump) for the authority PDA chosen by `source` and checks the account address.
fn authority_seed(program_id: &Address, agent: &AccountView, a: &Agent, source: u8, authority: &AccountView) -> Result<(&'static [u8], u8), ProgramError> {
    let (seed, bump) = match source {
        SRC_VAULT => (SEED_VAULT, a.vault_bump),
        SRC_REWARD => (SEED_REWARD, a.reward_bump),
        _ => return Err(CmError::BadParams.into()),
    };
    pda_check(authority, &[seed, agent.address().as_ref(), &[bump]], program_id)?;
    Ok((seed, bump))
}

fn is_token_program(a: &Address) -> bool {
    a == &TOKEN_PROGRAM || a == &TOKEN_2022_PROGRAM
}

/// Parses an initialized SPL token account: returns (mint, owner, amount).
fn token_account(ta: &AccountView) -> Result<(Address, Address, u64), ProgramError> {
    req!(is_token_program(&ta.owner()), CmError::BadTokenAccount);
    let d = ta.try_borrow()?;
    req!(d.len() >= TOKEN_ACCOUNT_LEN && d[TA_STATE] != 0, CmError::BadTokenAccount);
    Ok((rd_addr(&d, TA_MINT), rd_addr(&d, TA_OWNER), rd_u64(&d, TA_AMOUNT)))
}

/// True if the token account has no delegate and no close authority.
fn token_clean(ta: &AccountView) -> Result<bool, ProgramError> {
    let d = ta.try_borrow()?;
    Ok(d.len() >= TOKEN_ACCOUNT_LEN && d[TA_DELEGATE_TAG] == 0 && d[TA_CLOSE_AUTH_TAG] == 0)
}

fn rent_min0() -> Result<u64, ProgramError> {
    Ok(Rent::get()?.try_minimum_balance(0)?)
}

/// Free native SOL of a system-owned PDA above its rent-exempt minimum.
fn free_lamports(a: &AccountView, rent0: u64) -> u64 {
    a.lamports().saturating_sub(rent0)
}

// ---------------------------------------------------------------- admin
/// InitConfig. Accounts: 0 payer [s,w], 1 admin [s] (must be the program upgrade authority),
/// 2 config [w], 3 program_data, 4 system. Data: executor [32].
fn init_config(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let payer = acc(accounts, 0)?;
    let admin = acc(accounts, 1)?;
    let cfg = acc(accounts, 2)?;
    let pdata = acc(accounts, 3)?;
    req!(data.len() == 32, CmError::InvalidInstruction);
    req!(admin.is_signer(), CmError::NotAdmin);
    // Only the upgrade authority of this program can create the config (prevents front-running).
    let (pd_addr, _) = Address::find_program_address(&[program_id.as_ref()], &BPF_UPGRADEABLE_LOADER);
    req!(pdata.address() == &pd_addr && pdata.owned_by(&BPF_UPGRADEABLE_LOADER), CmError::BadProgramData);
    {
        let d = pdata.try_borrow()?;
        req!(d.len() >= 45 && d[0] == 3 && d[12] == 1, CmError::BadProgramData);
        req!(&d[13..45] == admin.address().as_ref(), CmError::NotAdmin);
    }
    req!(cfg.lamports() == 0, CmError::AlreadyInitialized);
    let (cfg_addr, bump) = Address::find_program_address(&[SEED_CONFIG], program_id);
    req!(cfg.address() == &cfg_addr, CmError::BadPda);
    let bump_b = [bump];
    let seeds = [Seed::from(SEED_CONFIG), Seed::from(&bump_b)];
    CreateAccount::with_minimum_balance(&payer, &cfg, CONFIG_LEN as u64, program_id, None)?
        .invoke_signed(&[Signer::from(&seeds)])?;
    let mut cfg = cfg;
    let mut d = cfg.try_borrow_mut()?;
    d[0] = CONFIG_DISC;
    d[CFG_BUMP] = bump;
    d[CFG_ADMIN..CFG_ADMIN + 32].copy_from_slice(admin.address().as_ref());
    d[CFG_EXECUTOR..CFG_EXECUTOR + 32].copy_from_slice(&data[..32]);
    Ok(())
}

/// SetExecutor / SetAdmin. Accounts: 0 admin [s], 1 config [w], 2 new key.
fn set_key(program_id: &Address, accounts: &[AccountView], tag: u8) -> ProgramResult {
    let admin = acc(accounts, 0)?;
    let mut cfg = acc(accounts, 1)?;
    let new_key = acc(accounts, 2)?;
    let c = load_config(program_id, &cfg)?;
    req!(admin.is_signer() && admin.address() == &c.admin, CmError::NotAdmin);
    let off = if tag == ix::SET_EXECUTOR { CFG_EXECUTOR } else { CFG_ADMIN };
    let mut d = cfg.try_borrow_mut()?;
    d[off..off + 32].copy_from_slice(new_key.address().as_ref());
    Ok(())
}

/// SetPaused: emergency stop of swaps for all agents. No access to funds.
/// Accounts: 0 admin [s], 1 config [w]. Data: paused u8.
fn set_paused(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let admin = acc(accounts, 0)?;
    let mut cfg = acc(accounts, 1)?;
    req!(data.len() == 1, CmError::InvalidInstruction);
    let c = load_config(program_id, &cfg)?;
    req!(admin.is_signer() && admin.address() == &c.admin, CmError::NotAdmin);
    cfg.try_borrow_mut()?[CFG_PAUSED] = (data[0] != 0) as u8;
    Ok(())
}

// ---------------------------------------------------------------- create agent
/// CreateAgent. Accounts: 0 executor [s,w] (payer), 1 config, 2 agent [w], 3 vault [w],
/// 4 inbox [w], 5 reward [w], 6 creator, 7 id (coin mint for coin agents), 8 system.
/// Data: mode u8 | max_trade_bps u16 | profit_bps u16 | platform_fee_bps u16 |
///       max_trade_lamports u64 | strategy_hash [32] | parent [32] | rules_len u16 | rules |
///       wins_bps u16 (only with MODE_BYTE_WINS_BURN: share of profit to the $CHAINMIND buyback pool).
fn create_agent(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let payer = acc(accounts, 0)?;
    let cfg = acc(accounts, 1)?;
    let agent = acc(accounts, 2)?;
    let vault = acc(accounts, 3)?;
    let inbox = acc(accounts, 4)?;
    let reward = acc(accounts, 5)?;
    let creator = acc(accounts, 6)?;
    let id = acc(accounts, 7)?;
    require_executor(program_id, &cfg, &payer, false)?;

    const FIXED: usize = 1 + 2 + 2 + 2 + 8 + 32 + 32 + 2;
    req!(data.len() >= FIXED, CmError::InvalidInstruction);
    let mode_byte = data[0];
    let coin_trader = mode_byte & MODE_BYTE_COIN_TRADER != 0;
    let wins_burn = mode_byte & MODE_BYTE_WINS_BURN != 0;
    req!(mode_byte & !(MODE_BYTE_COIN_TRADER | MODE_BYTE_WINS_BURN | 0x0F) == 0, CmError::BadMode);
    let mode = mode_byte & 0x0F;
    let max_trade_bps = rd_u16(data, 1);
    let profit_bps = rd_u16(data, 3);
    let platform_fee_bps = rd_u16(data, 5);
    let max_trade_lamports = rd_u64(data, 7);
    let strategy_hash = &data[15..47];
    let parent = &data[47..79];
    let rules_len = rd_u16(data, 79) as usize;
    let tail = if wins_burn { WINS_BPS_LEN } else { 0 };
    req!(mode <= MODE_PRIVATE, CmError::BadMode);
    req!(max_trade_bps <= 10_000 && profit_bps <= 10_000 && platform_fee_bps <= 10_000, CmError::BadParams);
    req!(rules_len > 0 && rules_len <= MAX_RULES_LEN && data.len() == FIXED + rules_len + tail, CmError::BadRules);
    let rules = &data[FIXED..FIXED + rules_len];
    // Wins burn: only an agent with its own coin (burn / holders), never together with the coin-trader share;
    // the coin share and the $CHAINMIND share together never exceed the profit.
    let wins_bps = if wins_burn {
        req!(!coin_trader && (mode == MODE_BURN || mode == MODE_HOLDERS), CmError::BadMode);
        let w = rd_u16(data, FIXED + rules_len);
        req!(w > 0 && profit_bps as u32 + w as u32 <= 10_000, CmError::BadParams);
        w
    } else {
        0
    };
    // Coin trader: the coin is an existing initialized mint (account 9), not WSOL; the owner share and the
    // platform share of profit together never exceed the profit.
    let coin = if coin_trader {
        req!(mode == MODE_BURN || mode == MODE_HOLDERS, CmError::BadMode);
        req!(profit_bps as u32 + platform_fee_bps as u32 <= 10_000, CmError::BadParams);
        let coin = acc(accounts, 9)?;
        req!(is_token_program(&coin.owner()) && coin.address() != &WSOL_MINT, CmError::BadParams);
        {
            let d = coin.try_borrow()?;
            // a mint: 82 bytes (Token) or Token-2022 with extensions (account type byte 165 = 1 = Mint);
            // a token account (165 bytes, or type 2) is not a coin
            let is_mint = d.len() == MINT_LEN || (d.len() > TOKEN_ACCOUNT_LEN && d[TOKEN_ACCOUNT_LEN] == 1);
            req!(is_mint && d[MINT_IS_INITIALIZED] == 1, CmError::BadParams);
        }
        Some(*coin.address())
    } else {
        None
    };

    let (agent_addr, bump) = Address::find_program_address(&[SEED_AGENT, id.address().as_ref()], program_id);
    req!(agent.address() == &agent_addr, CmError::BadPda);
    req!(agent.lamports() == 0, CmError::AlreadyInitialized);
    let (vault_addr, vault_bump) = Address::find_program_address(&[SEED_VAULT, agent_addr.as_ref()], program_id);
    let (inbox_addr, inbox_bump) = Address::find_program_address(&[SEED_INBOX, agent_addr.as_ref()], program_id);
    let (reward_addr, reward_bump) = Address::find_program_address(&[SEED_REWARD, agent_addr.as_ref()], program_id);
    req!(vault.address() == &vault_addr && inbox.address() == &inbox_addr && reward.address() == &reward_addr, CmError::BadPda);

    let space = AGENT_HEADER_LEN + rules_len + tail;
    let bump_b = [bump];
    let seeds = [Seed::from(SEED_AGENT), Seed::from(id.address().as_ref()), Seed::from(&bump_b)];
    CreateAccount::with_minimum_balance(&payer, &agent, space as u64, program_id, None)?
        .invoke_signed(&[Signer::from(&seeds)])?;

    // PDA recipients must exist (rent-exempt) before pump.fun distributes fees to them.
    let rent0 = rent_min0()?;
    for pda in [&vault, &inbox, &reward] {
        let have = pda.lamports();
        if have < rent0 {
            Transfer { from: &payer, to: pda, lamports: rent0 - have }.invoke()?;
        }
    }

    let clock = Clock::get()?;
    let rules_hash = sha256(&[rules]);
    let mut agent = agent;
    let mut d = agent.try_borrow_mut()?;
    d[A_DISC] = AGENT_DISC;
    d[A_VERSION] = LAYOUT_VERSION;
    d[A_MODE] = mode;
    d[A_BUMP] = bump;
    d[A_VAULT_BUMP] = vault_bump;
    d[A_INBOX_BUMP] = inbox_bump;
    d[A_REWARD_BUMP] = reward_bump;
    d[A_ID..A_ID + 32].copy_from_slice(id.address().as_ref());
    d[A_CREATOR..A_CREATOR + 32].copy_from_slice(creator.address().as_ref());
    if let Some(coin) = coin {
        d[A_FLAGS] = FLAG_COIN_TRADER;
        d[A_MINT..A_MINT + 32].copy_from_slice(coin.as_ref());
    } else if mode != MODE_PRIVATE {
        d[A_MINT..A_MINT + 32].copy_from_slice(id.address().as_ref());
        if wins_burn {
            d[A_FLAGS] = FLAG_WINS_BURN;
        }
    }
    d[A_PARENT..A_PARENT + 32].copy_from_slice(parent);
    d[A_STRATEGY_HASH..A_STRATEGY_HASH + 32].copy_from_slice(strategy_hash);
    d[A_RULES_HASH..A_RULES_HASH + 32].copy_from_slice(&rules_hash);
    wr_u64(&mut d, A_MAX_TRADE_LAMPORTS, max_trade_lamports);
    wr_u16(&mut d, A_MAX_TRADE_BPS, max_trade_bps);
    wr_u16(&mut d, A_PROFIT_BPS, profit_bps);
    wr_u16(&mut d, A_PLATFORM_FEE_BPS, platform_fee_bps);
    wr_u16(&mut d, A_RULES_LEN, rules_len as u16);
    wr_u64(&mut d, A_CREATED_SLOT, clock.slot);
    wr_u64(&mut d, A_CREATED_TS, clock.unix_timestamp as u64);
    d[AGENT_HEADER_LEN..AGENT_HEADER_LEN + rules_len].copy_from_slice(rules);
    if wins_burn {
        wr_u16(&mut d, AGENT_HEADER_LEN + rules_len, wins_bps);
    }
    Ok(())
}

// ---------------------------------------------------------------- deposits
/// SweepInbox (permissionless). Moves deposits/fees from inbox into the bank. They raise the
/// high-water mark, so deposits are never counted as profit.
/// Accounts: 0 agent [w], 1 inbox [w], 2 vault [w], 3 system.
fn sweep_inbox(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let mut agent = acc(accounts, 0)?;
    let inbox = acc(accounts, 1)?;
    let vault = acc(accounts, 2)?;
    let a = load_agent(program_id, &agent)?;
    pda_check(&inbox, &[SEED_INBOX, agent.address().as_ref(), &[a.inbox_bump]], program_id)?;
    pda_check(&vault, &[SEED_VAULT, agent.address().as_ref(), &[a.vault_bump]], program_id)?;
    let amount = free_lamports(&inbox, rent_min0()?);
    req!(amount > 0, CmError::NothingToDo);
    let bump_b = [a.inbox_bump];
    let seeds = [Seed::from(SEED_INBOX), Seed::from(agent.address().as_ref()), Seed::from(&bump_b)];
    Transfer { from: &inbox, to: &vault, lamports: amount }.invoke_signed(&[Signer::from(&seeds)])?;
    let mut d = agent.try_borrow_mut()?;
    let hwm = rd_u64(&d, A_HWM).checked_add(amount).ok_or(CmError::Math)?;
    let tin = rd_u64(&d, A_TOTAL_IN).checked_add(amount).ok_or(CmError::Math)?;
    wr_u64(&mut d, A_HWM, hwm);
    wr_u64(&mut d, A_TOTAL_IN, tin);
    Ok(())
}

// ---------------------------------------------------------------- token account housekeeping
/// EnsureAta (executor): create the authority's associated token account for `mint`,
/// paid by the authority itself (rent stays inside the agent's funds).
/// Accounts: 0 executor [s], 1 config, 2 agent, 3 authority [w], 4 ata [w], 5 mint,
/// 6 system, 7 token program, 8 ATA program. Data: source u8.
fn ensure_ata(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let executor = acc(accounts, 0)?;
    let cfg = acc(accounts, 1)?;
    let agent = acc(accounts, 2)?;
    let authority = acc(accounts, 3)?;
    let ata = acc(accounts, 4)?;
    let mint = acc(accounts, 5)?;
    let system = acc(accounts, 6)?;
    let token_prog = acc(accounts, 7)?;
    let ata_prog = acc(accounts, 8)?;
    req!(data.len() == 1, CmError::InvalidInstruction);
    require_executor(program_id, &cfg, &executor, false)?;
    let a = load_agent(program_id, &agent)?;
    let (seed, bump) = authority_seed(program_id, &agent, &a, data[0], &authority)?;
    req!(ata_prog.address() == &ATA_PROGRAM && is_token_program(token_prog.address()), CmError::BadParams);
    req!(system.address() == &SYSTEM_PROGRAM, CmError::BadParams);
    let metas = [
        InstructionAccount::writable_signer(authority.address()),
        InstructionAccount::writable(ata.address()),
        InstructionAccount::readonly(authority.address()),
        InstructionAccount::readonly(mint.address()),
        InstructionAccount::readonly(system.address()),
        InstructionAccount::readonly(token_prog.address()),
    ];
    let ixv = InstructionView { program_id: &ATA_PROGRAM, accounts: &metas, data: &[1u8] };
    let bump_b = [bump];
    let seeds = [Seed::from(seed), Seed::from(agent.address().as_ref()), Seed::from(&bump_b)];
    invoke_signed(&ixv, &[&authority, &ata, &authority, &mint, &system, &token_prog], &[Signer::from(&seeds)])
}

/// Wrap (executor): move native SOL of the authority into its own WSOL token account.
/// Bank value is unchanged (bank = lamports of authority + lamports of its WSOL account).
/// Accounts: 0 executor [s], 1 config, 2 agent, 3 authority [w], 4 wsol account [w], 5 system,
/// 6 token program. Data: source u8 | amount u64.
fn wrap(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let executor = acc(accounts, 0)?;
    let cfg = acc(accounts, 1)?;
    let agent = acc(accounts, 2)?;
    let authority = acc(accounts, 3)?;
    let wsol = acc(accounts, 4)?;
    let token_prog = acc(accounts, 6)?;
    req!(data.len() == 9, CmError::InvalidInstruction);
    require_executor(program_id, &cfg, &executor, false)?;
    let a = load_agent(program_id, &agent)?;
    let (seed, bump) = authority_seed(program_id, &agent, &a, data[0], &authority)?;
    let (mint, owner, _) = token_account(&wsol)?;
    req!(mint == WSOL_MINT && &owner == authority.address() && wsol.owned_by(&TOKEN_PROGRAM), CmError::BadTokenAccount);
    req!(token_prog.address() == &TOKEN_PROGRAM, CmError::BadParams);
    let amount = rd_u64(data, 1);
    req!(amount <= free_lamports(&authority, rent_min0()?), CmError::InsufficientNative);
    let bump_b = [bump];
    let seeds = [Seed::from(seed), Seed::from(agent.address().as_ref()), Seed::from(&bump_b)];
    Transfer { from: &authority, to: &wsol, lamports: amount }.invoke_signed(&[Signer::from(&seeds)])?;
    // SyncNative = 17
    let metas = [InstructionAccount::writable(wsol.address())];
    invoke_signed(&InstructionView { program_id: &TOKEN_PROGRAM, accounts: &metas, data: &[17u8] }, &[&wsol], &[])
}

/// CloseTokenAccount (executor): close an empty token account or the WSOL account of the
/// authority. All lamports go back to the same authority (unwraps WSOL into native SOL).
/// Accounts: 0 executor [s], 1 config, 2 agent, 3 authority [w], 4 token account [w],
/// 5 token program. Data: source u8.
fn close_token_account(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let executor = acc(accounts, 0)?;
    let cfg = acc(accounts, 1)?;
    let agent = acc(accounts, 2)?;
    let authority = acc(accounts, 3)?;
    let ta = acc(accounts, 4)?;
    let token_prog = acc(accounts, 5)?;
    req!(data.len() == 1, CmError::InvalidInstruction);
    require_executor(program_id, &cfg, &executor, false)?;
    let a = load_agent(program_id, &agent)?;
    let (seed, bump) = authority_seed(program_id, &agent, &a, data[0], &authority)?;
    let (mint, owner, amount) = token_account(&ta)?;
    req!(&owner == authority.address(), CmError::BadTokenAccount);
    req!(mint == WSOL_MINT || amount == 0, CmError::BadTokenAccount);
    req!(token_prog.address() == &ta.owner(), CmError::BadParams);
    // CloseAccount = 9: account, destination, owner
    let metas = [
        InstructionAccount::writable(ta.address()),
        InstructionAccount::writable(authority.address()),
        InstructionAccount::readonly_signer(authority.address()),
    ];
    let bump_b = [bump];
    let seeds = [Seed::from(seed), Seed::from(agent.address().as_ref()), Seed::from(&bump_b)];
    invoke_signed(
        &InstructionView { program_id: token_prog.address(), accounts: &metas, data: &[9u8] },
        &[&ta, &authority, &authority],
        &[Signer::from(&seeds)],
    )
}

// ---------------------------------------------------------------- swap
const SIDE_BUY: u8 = 0;
const SIDE_SELL: u8 = 1;

/// Swap (executor). CPI into a whitelisted DEX with the authority PDA as signer.
/// Accounts: 0 executor [s], 1 config, 2 agent, 3 authority [w], 4 authority WSOL account [w],
/// 5 authority token account for the traded mint [w], 6 swap program, 7.. accounts of the DEX
/// instruction (in order). Data: side u8 | source u8 | amount_in u64 | min_out u64 | dex data.
///
/// buy  (SOL -> token): bank decrease <= amount_in, token increase >= min_out
/// sell (token -> SOL): token decrease <= amount_in, bank increase >= min_out
/// bank = lamports(authority) + lamports(WSOL account). In both cases no other token account
/// owned by the authority that is passed to the DEX may lose balance.
fn swap(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let executor = acc(accounts, 0)?;
    let cfg = acc(accounts, 1)?;
    let agent = acc(accounts, 2)?;
    let authority = acc(accounts, 3)?;
    let wsol = acc(accounts, 4)?;
    let tok = acc(accounts, 5)?;
    let dex = acc(accounts, 6)?;
    req!(data.len() >= 18, CmError::InvalidInstruction);
    let side = data[0];
    let source = data[1];
    let amount_in = rd_u64(data, 2);
    let min_out = rd_u64(data, 10);
    let dex_data = &data[18..];
    req!(side == SIDE_BUY || side == SIDE_SELL, CmError::BadParams);
    require_executor(program_id, &cfg, &executor, true)?;
    let a = load_agent(program_id, &agent)?;
    let (seed, bump) = authority_seed(program_id, &agent, &a, source, &authority)?;
    let dex_id = *dex.address();
    req!(dex_id == JUPITER_V6 || dex_id == PUMP || dex_id == PUMP_AMM, CmError::NotWhitelisted);

    let (wmint, wowner, _) = token_account(&wsol)?;
    req!(wmint == WSOL_MINT && &wowner == authority.address(), CmError::BadTokenAccount);
    let (tmint, towner, tok_before) = token_account(&tok)?;
    req!(&towner == authority.address() && tmint != WSOL_MINT, CmError::BadTokenAccount);
    req!(tok.address() != wsol.address(), CmError::BadTokenAccount);

    if source == SRC_REWARD {
        // The reward pool can only buy back the agent's own coin (burn mode).
        req!(a.mode == MODE_BURN && side == SIDE_BUY && tmint == a.mint, CmError::BadMode);
    }
    let bank_before = authority.lamports().checked_add(wsol.lamports()).ok_or(CmError::Math)?;
    if side == SIDE_BUY && source == SRC_VAULT {
        if a.max_trade_lamports > 0 {
            req!(amount_in <= a.max_trade_lamports, CmError::TradeTooLarge);
        }
        if a.max_trade_bps > 0 {
            let cap = (bank_before as u128 * a.max_trade_bps as u128 / 10_000) as u64;
            req!(amount_in <= cap, CmError::TradeTooLarge);
        }
    }

    // Snapshot every other authority-owned token account passed to the DEX.
    let rest = &accounts[7..];
    let mut watched: Vec<(usize, u64)> = Vec::new();
    for (i, x) in rest.iter().enumerate() {
        if x.address() == wsol.address() || x.address() == tok.address() {
            continue;
        }
        if is_token_program(&x.owner()) && x.data_len() >= TOKEN_ACCOUNT_LEN {
            let d = x.try_borrow()?;
            if &d[TA_OWNER..TA_OWNER + 32] == authority.address().as_ref() && d[TA_STATE] != 0 {
                watched.push((i, rd_u64(&d, TA_AMOUNT)));
            }
        }
    }

    // CPI: the authority PDA signs; every other signer/writable flag is inherited.
    let mut metas: Vec<InstructionAccount> = Vec::with_capacity(rest.len());
    for x in rest.iter() {
        let signer = x.is_signer() || x.address() == authority.address();
        metas.push(InstructionAccount::new(x.address(), x.is_writable(), signer));
    }
    let bump_b = [bump];
    let seeds = [Seed::from(seed), Seed::from(agent.address().as_ref()), Seed::from(&bump_b)];
    invoke_signed_with_slice(&InstructionView { program_id: &dex_id, accounts: &metas, data: dex_data }, rest, &[Signer::from(&seeds)])?;

    // Post-checks.
    // The authority must stay a plain system account (no Assign/Allocate through its signature).
    req!(authority.owned_by(&SYSTEM_PROGRAM) && authority.data_len() == 0, CmError::ForeignBalanceDecreased);
    // No delegate / close authority may be planted on the authority's token accounts.
    req!(token_clean(&tok)? && token_clean(&wsol)?, CmError::ForeignBalanceDecreased);
    let bank_after = authority.lamports().checked_add(wsol.lamports()).ok_or(CmError::Math)?;
    let (tmint2, towner2, tok_after) = token_account(&tok)?;
    req!(tmint2 == tmint && towner2 == towner, CmError::BadTokenAccount);
    let (wmint2, wowner2, _) = token_account(&wsol)?;
    req!(wmint2 == WSOL_MINT && &wowner2 == authority.address(), CmError::BadTokenAccount);
    if side == SIDE_BUY {
        req!(bank_before.saturating_sub(bank_after) <= amount_in, CmError::SpentTooMuch);
        req!(tok_after >= tok_before && tok_after - tok_before >= min_out, CmError::ReceivedTooLittle);
    } else {
        req!(tok_before.saturating_sub(tok_after) <= amount_in, CmError::SpentTooMuch);
        req!(bank_after >= bank_before && bank_after - bank_before >= min_out, CmError::ReceivedTooLittle);
    }
    for (i, before) in watched {
        let x = &rest[i];
        let ok = if is_token_program(&x.owner()) && x.data_len() >= TOKEN_ACCOUNT_LEN {
            let d = x.try_borrow()?;
            &d[TA_OWNER..TA_OWNER + 32] == authority.address().as_ref()
                && rd_u64(&d, TA_AMOUNT) >= before
                && d[TA_DELEGATE_TAG] == 0
                && d[TA_CLOSE_AUTH_TAG] == 0
        } else {
            false
        };
        req!(ok, CmError::ForeignBalanceDecreased);
    }
    Ok(())
}

// ---------------------------------------------------------------- profit share
/// SettleProfit (permissionless). If bank > high-water mark, `profit_bps` of the profit moves
/// from the vault to the reward pool, and the mark is raised. Recovering losses pays nothing.
/// Accounts: 0 agent [w], 1 vault [w], 2 vault WSOL account (or any vault-owned WSOL account;
/// pass the system program if none), 3 reward [w], 4 system,
/// 5 $CHAINMIND buyback pool [w] (coin traders: `platform_fee_bps`, wins-burn agents: `wins_bps` of the same
///   profit goes there; not needed for other agents).
fn settle_profit(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let mut agent = acc(accounts, 0)?;
    let vault = acc(accounts, 1)?;
    let wsol = acc(accounts, 2)?;
    let reward = acc(accounts, 3)?;
    let a = load_agent(program_id, &agent)?;
    pda_check(&vault, &[SEED_VAULT, agent.address().as_ref(), &[a.vault_bump]], program_id)?;
    pda_check(&reward, &[SEED_REWARD, agent.address().as_ref(), &[a.reward_bump]], program_id)?;
    let rent0 = rent_min0()?;
    let mut wsol_lamports = 0u64;
    if is_token_program(&wsol.owner()) {
        let (m, o, _) = token_account(&wsol)?;
        req!(m == WSOL_MINT && &o == vault.address(), CmError::BadTokenAccount);
        wsol_lamports = wsol.lamports();
    }
    let bank = free_lamports(&vault, rent0).checked_add(wsol_lamports).ok_or(CmError::Math)?;
    let (hwm, wins_bps) = {
        let d = agent.try_borrow()?;
        let wins_bps = if a.flags & FLAG_WINS_BURN != 0 {
            let o = AGENT_HEADER_LEN + rd_u16(&d, A_RULES_LEN) as usize;
            req!(d.len() >= o + WINS_BPS_LEN, CmError::BadAgent);
            rd_u16(&d, o)
        } else {
            0
        };
        (rd_u64(&d, A_HWM), wins_bps)
    };
    req!(bank > hwm, CmError::NothingToDo);
    let share = ((bank - hwm) as u128 * a.profit_bps as u128 / 10_000) as u64;
    // Coin traders send `platform_fee_bps`, wins-burn agents `wins_bps` of the same profit to the $CHAINMIND pool.
    let coin_trader = a.flags & FLAG_COIN_TRADER != 0;
    let to_platform = coin_trader || a.flags & FLAG_WINS_BURN != 0;
    let platform_bps = if coin_trader { a.platform_fee_bps } else { wins_bps };
    let platform_share = if to_platform { ((bank - hwm) as u128 * platform_bps as u128 / 10_000) as u64 } else { 0 };
    let total = share.checked_add(platform_share).ok_or(CmError::Math)?;
    let bump_b = [a.vault_bump];
    let seeds = [Seed::from(SEED_VAULT), Seed::from(agent.address().as_ref()), Seed::from(&bump_b)];
    if total > 0 {
        req!(total <= free_lamports(&vault, rent0), CmError::InsufficientNative);
    }
    if share > 0 {
        Transfer { from: &vault, to: &reward, lamports: share }.invoke_signed(&[Signer::from(&seeds)])?;
    }
    if to_platform {
        let pool = acc(accounts, 5)?;
        req!(pool.address() == &platform_buyback_pool(program_id), CmError::BadPda);
        if platform_share > 0 {
            Transfer { from: &vault, to: &pool, lamports: platform_share }.invoke_signed(&[Signer::from(&seeds)])?;
        }
    }
    let mut d = agent.try_borrow_mut()?;
    wr_u64(&mut d, A_HWM, bank - total);
    let ps = rd_u64(&d, A_PROFIT_SHARED).checked_add(total).ok_or(CmError::Math)?;
    wr_u64(&mut d, A_PROFIT_SHARED, ps);
    Ok(())
}

/// Reward pool of the agent whose id is the $CHAINMIND mint (the $CHAINMIND trader, burn mode).
fn platform_buyback_pool(program_id: &Address) -> Address {
    let (agent, _) = Address::find_program_address(&[SEED_AGENT, PLATFORM_TOKEN_MINT.as_ref()], program_id);
    Address::find_program_address(&[SEED_REWARD, agent.as_ref()], program_id).0
}

// ---------------------------------------------------------------- holders mode
/// PayoutHolders (executor). SOL from the reward pool to holders of the agent coin.
/// Each payment is capped: amount * supply <= pool * holder_balance (pro-rata share of the
/// pool measured at the start of this instruction). No duplicates within one call.
/// Accounts: 0 executor [s], 1 config, 2 agent [w], 3 reward [w], 4 mint, 5 system,
/// then pairs (holder token account, holder wallet [w]). Data: n u8 | amounts u64[n].
fn payout_holders(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let executor = acc(accounts, 0)?;
    let cfg = acc(accounts, 1)?;
    let mut agent = acc(accounts, 2)?;
    let reward = acc(accounts, 3)?;
    let mint = acc(accounts, 4)?;
    require_executor(program_id, &cfg, &executor, false)?;
    let a = load_agent(program_id, &agent)?;
    req!(a.mode == MODE_HOLDERS, CmError::BadMode);
    pda_check(&reward, &[SEED_REWARD, agent.address().as_ref(), &[a.reward_bump]], program_id)?;
    req!(mint.address() == &a.mint && is_token_program(&mint.owner()), CmError::BadParams);
    let supply = {
        let d = mint.try_borrow()?;
        req!(d.len() >= MINT_LEN, CmError::BadParams);
        rd_u64(&d, MINT_SUPPLY)
    };
    req!(supply > 0, CmError::BadParams);
    req!(!data.is_empty(), CmError::InvalidInstruction);
    let n = data[0] as usize;
    req!(n > 0 && data.len() == 1 + 8 * n && accounts.len() >= 6 + 2 * n, CmError::InvalidInstruction);
    let pool = free_lamports(&reward, rent_min0()?);
    let bump_b = [a.reward_bump];
    let seeds = [Seed::from(SEED_REWARD), Seed::from(agent.address().as_ref()), Seed::from(&bump_b)];
    let mut total: u64 = 0;
    for i in 0..n {
        let ta = acc(accounts, 6 + 2 * i)?;
        let wallet = acc(accounts, 7 + 2 * i)?;
        let amount = rd_u64(data, 1 + 8 * i);
        let (m, owner, bal) = token_account(&ta)?;
        req!(m == a.mint && &owner == wallet.address(), CmError::BadTokenAccount);
        req!(wallet.address() != reward.address(), CmError::BadParams);
        for j in 0..i {
            req!(accounts[7 + 2 * j].address() != wallet.address(), CmError::DuplicateHolder);
        }
        req!((amount as u128) * (supply as u128) <= (pool as u128) * (bal as u128), CmError::OverShare);
        total = total.checked_add(amount).ok_or(CmError::Math)?;
        req!(total <= pool, CmError::OverShare);
        if amount > 0 {
            Transfer { from: &reward, to: &wallet, lamports: amount }.invoke_signed(&[Signer::from(&seeds)])?;
        }
    }
    let mut d = agent.try_borrow_mut()?;
    let p = rd_u64(&d, A_PAID_OUT).checked_add(total).ok_or(CmError::Math)?;
    wr_u64(&mut d, A_PAID_OUT, p);
    Ok(())
}

/// PayGas: refunds the network fee of an agent trade from the bank to the executor.
/// accounts: 0 executor (signer, writable, = config executor), 1 config, 2 agent, 3 vault (writable),
///           4 instructions sysvar. data: u64 lamports (<= MAX_GAS_PER_TX).
/// Only as a top-level instruction (no CPI), exactly one PayGas of this program per transaction, and the
/// transaction must carry a top-level Swap of this program for the same agent.
fn pay_gas(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let executor = acc(accounts, 0)?;
    let cfg = acc(accounts, 1)?;
    let agent = acc(accounts, 2)?;
    let vault = acc(accounts, 3)?;
    let ixs_acc = acc(accounts, 4)?;
    req!(data.len() == 8, CmError::InvalidInstruction);
    let lamports = rd_u64(data, 0);
    req!(lamports > 0 && lamports <= MAX_GAS_PER_TX, CmError::GasTooHigh);
    require_executor(program_id, &cfg, &executor, true)?;
    let a = load_agent(program_id, &agent)?;
    pda_check(&vault, &[SEED_VAULT, agent.address().as_ref(), &[a.vault_bump]], program_id)?;
    {
        let ixs = Instructions::try_from(&ixs_acc)?;
        // the current top-level instruction must be this PayGas (a CPI from another program would show its own ix)
        let cur = ixs.load_instruction_at(ixs.load_current_index() as usize)?;
        req!(cur.get_program_id() == program_id && cur.get_instruction_data().first() == Some(&ix::PAY_GAS), CmError::GasWithoutSwap);
        let mut pay_gas_count = 0usize;
        let mut has_swap = false;
        for i in 0..ixs.num_instructions() {
            let x = ixs.load_instruction_at(i)?;
            if x.get_program_id() != program_id {
                continue;
            }
            match x.get_instruction_data().first() {
                Some(&ix::PAY_GAS) => pay_gas_count += 1,
                Some(&ix::SWAP) => {
                    if x.num_account_metas() > 2 && &x.get_instruction_account_at(2)?.key == agent.address() {
                        has_swap = true;
                    }
                }
                _ => {}
            }
        }
        req!(pay_gas_count == 1 && has_swap, CmError::GasWithoutSwap);
    }
    req!(free_lamports(&vault, rent_min0()?) >= lamports, CmError::InsufficientNative);
    let bump_b = [a.vault_bump];
    let seeds = [Seed::from(SEED_VAULT), Seed::from(agent.address().as_ref()), Seed::from(&bump_b)];
    Transfer { from: &vault, to: &executor, lamports }.invoke_signed(&[Signer::from(&seeds)])?;
    Ok(())
}

// ---------------------------------------------------------------- burn mode
/// Burn (permissionless). Burns all agent coins held by the reward pool (bought back via Swap).
/// Accounts: 0 agent [w], 1 reward, 2 reward token account [w], 3 mint [w], 4 token program.
fn burn(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let mut agent = acc(accounts, 0)?;
    let reward = acc(accounts, 1)?;
    let ta = acc(accounts, 2)?;
    let mint = acc(accounts, 3)?;
    let token_prog = acc(accounts, 4)?;
    let a = load_agent(program_id, &agent)?;
    req!(a.mode == MODE_BURN, CmError::BadMode);
    pda_check(&reward, &[SEED_REWARD, agent.address().as_ref(), &[a.reward_bump]], program_id)?;
    req!(mint.address() == &a.mint && token_prog.address() == &mint.owner() && is_token_program(token_prog.address()), CmError::BadParams);
    let (m, owner, amount) = token_account(&ta)?;
    req!(m == a.mint && &owner == reward.address(), CmError::BadTokenAccount);
    req!(amount > 0, CmError::NothingToDo);
    // Burn = 8: account, mint, owner | amount u64
    let mut ixd = [0u8; 9];
    ixd[0] = 8;
    ixd[1..9].copy_from_slice(&amount.to_le_bytes());
    let metas = [
        InstructionAccount::writable(ta.address()),
        InstructionAccount::writable(mint.address()),
        InstructionAccount::readonly_signer(reward.address()),
    ];
    let bump_b = [a.reward_bump];
    let seeds = [Seed::from(SEED_REWARD), Seed::from(agent.address().as_ref()), Seed::from(&bump_b)];
    invoke_signed(
        &InstructionView { program_id: token_prog.address(), accounts: &metas, data: &ixd },
        &[&ta, &mint, &reward],
        &[Signer::from(&seeds)],
    )?;
    // reuse PAID_OUT? no: burned amount is visible from the token program; nothing else to store.
    let _ = &mut agent;
    Ok(())
}

// ---------------------------------------------------------------- decision log
/// LogDecisions (executor). Hash chain of decision batches: log_hash = sha256(log_hash || batch).
/// Accounts: 0 executor [s], 1 config, 2 agent [w]. Data: batch_hash [32] | count u32.
fn log_decisions(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let executor = acc(accounts, 0)?;
    let cfg = acc(accounts, 1)?;
    let mut agent = acc(accounts, 2)?;
    req!(data.len() == 36, CmError::InvalidInstruction);
    require_executor(program_id, &cfg, &executor, false)?;
    load_agent(program_id, &agent)?;
    let count = u32::from_le_bytes(data[32..36].try_into().unwrap()) as u64;
    let mut d = agent.try_borrow_mut()?;
    let h = sha256(&[&d[A_LOG_HASH..A_LOG_HASH + 32], &data[..32]]);
    d[A_LOG_HASH..A_LOG_HASH + 32].copy_from_slice(&h);
    let c = rd_u64(&d, A_LOG_COUNT).checked_add(count).ok_or(CmError::Math)?;
    wr_u64(&mut d, A_LOG_COUNT, c);
    Ok(())
}
