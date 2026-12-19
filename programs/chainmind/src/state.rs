//! Account layouts. All integers little-endian. Fixed offsets, no serialization framework.
//!
//! Agent account = HEADER (immutable part + mutable counters) followed by `rules` bytes.
//! Bytes [0, IMMUTABLE_END) and the rules are written once by `CreateAgent` and there is
//! no instruction in this program that writes them again.

use pinocchio::Address;

pub const CONFIG_DISC: u8 = 0xC0;
pub const AGENT_DISC: u8 = 0xA1;
pub const LAYOUT_VERSION: u8 = 1;

pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_AGENT: &[u8] = b"agent";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_INBOX: &[u8] = b"inbox";
pub const SEED_REWARD: &[u8] = b"reward";

// ---------------- Config ----------------
// 0 disc | 1 bump | 2 paused | 3..8 reserved | 8..40 admin | 40..72 executor
pub const CONFIG_LEN: usize = 72;
pub const CFG_BUMP: usize = 1;
pub const CFG_PAUSED: usize = 2;
pub const CFG_ADMIN: usize = 8;
pub const CFG_EXECUTOR: usize = 40;

// ---------------- Agent ----------------
pub const A_DISC: usize = 0;
pub const A_VERSION: usize = 1;
pub const A_MODE: usize = 2;
pub const A_BUMP: usize = 3;
pub const A_VAULT_BUMP: usize = 4;
pub const A_INBOX_BUMP: usize = 5;
pub const A_REWARD_BUMP: usize = 6;
/// Agent flags (byte 7 was padding: 0 for every agent created before the flag existed).
pub const A_FLAGS: usize = 7;
pub const A_ID: usize = 8;
pub const A_CREATOR: usize = 40;
pub const A_MINT: usize = 72;
pub const A_PARENT: usize = 104;
pub const A_STRATEGY_HASH: usize = 136;
pub const A_RULES_HASH: usize = 168;
pub const A_MAX_TRADE_LAMPORTS: usize = 200;
pub const A_MAX_TRADE_BPS: usize = 208;
pub const A_PROFIT_BPS: usize = 210;
pub const A_PLATFORM_FEE_BPS: usize = 212;
pub const A_RULES_LEN: usize = 214;
pub const A_CREATED_SLOT: usize = 216;
pub const A_CREATED_TS: usize = 224;
/// Everything before this offset never changes after CreateAgent.
pub const IMMUTABLE_END: usize = 232;
// mutable counters (only ever changed by program logic, never by a caller-supplied value)
pub const A_HWM: usize = 232;
pub const A_TOTAL_IN: usize = 240;
pub const A_PROFIT_SHARED: usize = 248;
pub const A_LOG_COUNT: usize = 256;
pub const A_LOG_HASH: usize = 264;
pub const A_PAID_OUT: usize = 296;
pub const AGENT_HEADER_LEN: usize = 304;
pub const MAX_RULES_LEN: usize = 1600;

pub const MODE_BURN: u8 = 0;
pub const MODE_HOLDERS: u8 = 1;
pub const MODE_PRIVATE: u8 = 2;

/// Coin trader: an agent for an existing coin (any SPL / Token-2022 mint), the agent id is a random key
/// and the coin mint is passed separately, so one coin can have several traders. Set at CreateAgent by
/// bit 0x10 of the mode byte. `platform_fee_bps` of such an agent is a share of its profit above the
/// high-water mark that SettleProfit sends to the $CHAINMIND buyback pool (see `platform_buyback_pool`).
pub const FLAG_COIN_TRADER: u8 = 1;
pub const MODE_BYTE_COIN_TRADER: u8 = 0x10;
/// Wins burn: an agent with its own coin whose profit above the high-water mark also feeds the $CHAINMIND
/// buyback pool. Set at CreateAgent by bit 0x20 of the mode byte; the share (`wins_bps`, u16) is written once
/// right after the rules (account offset AGENT_HEADER_LEN + rules_len), outside the rules hash, never rewritten.
pub const FLAG_WINS_BURN: u8 = 2;
pub const MODE_BYTE_WINS_BURN: u8 = 0x20;
pub const WINS_BPS_LEN: usize = 2;
pub const MINT_IS_INITIALIZED: usize = 45;

#[inline(always)]
pub fn rd_u64(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
#[inline(always)]
pub fn rd_u16(d: &[u8], o: usize) -> u16 {
    u16::from_le_bytes(d[o..o + 2].try_into().unwrap())
}
#[inline(always)]
pub fn wr_u64(d: &mut [u8], o: usize, v: u64) {
    d[o..o + 8].copy_from_slice(&v.to_le_bytes());
}
#[inline(always)]
pub fn wr_u16(d: &mut [u8], o: usize, v: u16) {
    d[o..o + 2].copy_from_slice(&v.to_le_bytes());
}
#[inline(always)]
pub fn rd_addr(d: &[u8], o: usize) -> Address {
    Address::new_from_array(d[o..o + 32].try_into().unwrap())
}

// ---------------- SPL token account / mint (Token and Token-2022 share the base layout) ----------------
pub const TOKEN_ACCOUNT_LEN: usize = 165;
pub const TA_MINT: usize = 0;
pub const TA_OWNER: usize = 32;
pub const TA_AMOUNT: usize = 64;
pub const TA_DELEGATE_TAG: usize = 72;
pub const TA_STATE: usize = 108;
pub const TA_CLOSE_AUTH_TAG: usize = 129;
pub const MINT_SUPPLY: usize = 36;
pub const MINT_LEN: usize = 82;
