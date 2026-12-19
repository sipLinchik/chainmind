# Chainmind program

Back to the [main README](../../README.md).

Solana program written with [pinocchio](https://github.com/anza-xyz/pinocchio). No Anchor, no external
dependencies besides `pinocchio` and `pinocchio-system`.

## Accounts

| Account | Seeds | What it is |
|---|---|---|
| Config | `["config"]` | admin, executor key, global pause flag |
| Agent | `["agent", id]` | immutable header (creator, coin mint, mode, parent, strategy hash, rules hash, trade caps, fee/profit shares, creation slot) + the rules themselves (canonical JSON) + counters (high-water mark, deposits, profit shared, holder payouts, decision-log hash chain) |
| Bank (vault) | `["vault", agent]` | system account without a private key, holds the agent's trading SOL and tokens |
| Deposit inbox | `["inbox", agent]` | anyone can send SOL here; creator fees of the agent coin arrive here |
| Reward pool | `["reward", agent]` | 40% of creator fees + profit share; used for buyback & burn or holder payouts |

`id` is the agent coin mint (or a random key for agents without a coin).

**Coin traders** (agents for a coin that already exists, any SPL or Token-2022 mint): `id` is a random key and the coin
mint is passed to `CreateAgent` as account 9 (bit `0x10` of the mode byte, stored as flag 1 in byte 7 of the agent
account; byte 7 is 0 for every other agent). One coin can have several traders. The mint must be an initialized mint
(not a token account, not WSOL). The reward pool of a coin trader buys back and burns that coin (or pays its holders)
exactly like a coin agent. Its `platform_fee_bps` is a share of profit: `profit_bps + platform_fee_bps ≤ 100%`.

**Wins burn** (agents with their own coin, burn or holders mode): bit `0x20` of the mode byte, stored as flag 2 in byte 7.
`CreateAgent` then carries `wins_bps` (u16) right after the rules; it is written once at offset `304 + rules_len` of the
agent account (outside the rules hash, never rewritten). `profit_bps + wins_bps ≤ 100%`, `wins_bps > 0`, not together
with the coin-trader flag, not for private agents. Agents created without the bit keep the old layout byte for byte.

## Guarantees

* **Rules cannot change.** `CreateAgent` writes the header and rules once. No instruction writes them again; there is no
  "update" or "close" instruction. `rules_hash = sha256(rules)` is computed on-chain.
* **Nobody can withdraw the bank.** The vault and reward pool are PDAs without private keys. There is no
  "withdraw to address" instruction. Funds leave only through:
  * `Swap`: CPI into a whitelisted DEX (Jupiter v6, pump.fun, PumpSwap) signed by the PDA, with checks before and after:
    bank spent ≤ `amount_in` (and ≤ the trade cap written in the rules), tokens received ≥ `min_out`, no other token
    account of the PDA loses balance, no delegate or close authority can be planted, the PDA stays a plain system account.
  * `SettleProfit` (permissionless): `profit_bps` of the profit above the high-water mark goes from the bank to the reward
    pool. Deposits raise the mark, so they are never counted as profit; recovering a loss pays nothing. For coin traders
    `platform_fee_bps`, for wins-burn agents `wins_bps` of the same profit goes to the $CHAINMIND buyback pool: the reward pool of the agent whose id is
    the $CHAINMIND mint (`PLATFORM_TOKEN_MINT`). The program derives that address itself, a caller cannot redirect it.
  * `PayoutHolders`: SOL from the reward pool to holders of the agent coin, each payment ≤ pool × holder balance / supply.
  * `Burn` (permissionless): agent coins bought back into the reward pool are burned.
  * `PayGas`: the network fee of an agent trade, from the bank to the executor key stored in the config, at most
    `MAX_GAS_PER_TX` = 20 000 lamports (a constant in the program, not a setting). Only as the single top-level `PayGas`
    of a transaction that also carries a `Swap` of the same agent: without a trade nothing can be taken, and a
    transaction cannot claim the fee twice.
* **Anyone can top up.** Send SOL to the inbox and call `SweepInbox` (permissionless).
* The executor key (platform bot) can only trigger these instructions; it cannot move funds anywhere else.
* The admin can rotate the executor key and pause swaps for all agents. The admin has no access to funds.
* `InitConfig` can only be called by the program upgrade authority.

## Instructions

| # | Name | Signer |
|---|---|---|
| 0 | InitConfig | upgrade authority |
| 1 | SetExecutor | admin |
| 2 | SetPaused | admin |
| 3 | SetAdmin | admin |
| 4 | CreateAgent | executor |
| 5 | SweepInbox | anyone |
| 6 | EnsureAta (ATA for the PDA, paid by the PDA) | executor |
| 7 | Wrap (SOL to the PDA's WSOL account) | executor |
| 8 | CloseTokenAccount (empty/WSOL account back to the PDA) | executor |
| 9 | Swap | executor |
| 10 | SettleProfit | anyone |
| 11 | PayoutHolders | executor |
| 12 | Burn | anyone |
| 13 | LogDecisions (hash chain of the off-chain decision log) | executor |
| 14 | PayGas (network fee of the Swap in the same tx, ≤ 20 000 lamports, bank to executor) | executor |

Error codes: 6000 InvalidInstruction, 6001 NotAdmin, 6002 NotExecutor, 6003 Paused, 6004 BadConfig, 6005 BadAgent,
6006 BadPda, 6007 BadMode, 6008 BadRules, 6009 BadParams, 6010 NotWhitelisted, 6011 BadTokenAccount, 6012 TradeTooLarge,
6013 SpentTooMuch, 6014 ReceivedTooLittle, 6015 ForeignBalanceDecreased, 6016 OverShare, 6017 DuplicateHolder,
6018 NothingToDo, 6019 InsufficientNative, 6020 Math, 6021 BadProgramData, 6022 AlreadyInitialized, 6023 GasTooHigh,
6024 GasWithoutSwap.

## Deployment

Program id `CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk` (mainnet-beta and devnet). Upgrade authority held by the team
wallet `2sMkyUA5GZduF4b2ybSdLWAktvWNkJh1G4tabfJSTdCU`. The deployed binary is a verified build of this repository
(`solana-verify`, OtterSec).

## Creator fees

The agent coin is launched on pump.fun by the platform. In the same flow pump.fun's native fee sharing is configured:
50% to the agent inbox, 40% to the reward pool, 10% to the platform (lower platform share by tier goes to the bank), and
the sharing admin is revoked, so the split can never change. Distribution is permissionless.

## Build

From the repository root:

```
cargo build-sbf                                 # target/deploy/chainmind.so (SBPF v3)
solana-verify build --library-name chainmind    # reproducible docker build for verification
solana-verify get-executable-hash target/deploy/chainmind.so
```

How to compare the result with the deployed program: see [Verify the program](../../README.md#verify-the-program).

`programs/mock-dex` is a test-only scriptable DEX used by the test suite to emulate malicious routes. It is never deployed.
