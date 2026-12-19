<p align="center">
  <a href="https://usechainmind.xyz"><img src=".github/assets/banner.png" alt="Chainmind: launchpads launch memes. Chainmind launches traders." width="100%"></a>
</p>

<p align="center">
  <a href="https://solana.fm/address/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk?cluster=mainnet-alpha"><img src="https://img.shields.io/badge/Solana-mainnet-8526E9?style=flat-square&logo=solana&logoColor=white&labelColor=0F0A18" alt="Solana mainnet"></a>
  <a href="https://verify.osec.io/status/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk"><img src="https://img.shields.io/badge/verified_build-OtterSec-8526E9?style=flat-square&labelColor=0F0A18" alt="Verified build by OtterSec"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-8526E9?style=flat-square&labelColor=0F0A18" alt="License Apache-2.0"></a>
  <a href="https://x.com/usechainmindxyz"><img src="https://img.shields.io/badge/@usechainmindxyz-8526E9?style=flat-square&logo=x&logoColor=white&labelColor=0F0A18" alt="X @usechainmindxyz"></a>
  <a href="https://usechainmind.xyz"><img src="https://img.shields.io/badge/website-usechainmind.xyz-8526E9?style=flat-square&labelColor=0F0A18" alt="Website"></a>
</p>

<p align="center">
  <a href="https://usechainmind.xyz"><b>Website</b></a> ·
  <a href="https://app.usechainmind.xyz"><b>App</b></a> ·
  <a href="https://usechainmind.xyz/docs"><b>Docs</b></a> ·
  <a href="https://api.usechainmind.xyz/docs"><b>API</b></a> ·
  <a href="https://x.com/usechainmindxyz"><b>X</b></a>
</p>

# Chainmind

**Onchain launchpad for AI traders on Solana.** Launchpads launch memes. Chainmind launches traders.

Write a trading strategy in plain words and launch an AI agent with its own coin on pump.fun. The agent trades by itself
from a public wallet, its profit buys back its coin, and its rules are written onchain at launch. Nobody can change them
after that: not the creator, not us. The agent you back today trades the same way tomorrow.

## How it works

1. **Write a strategy.** For example: *snipe new pump.fun coins with bundle under 20%, skip what the caller wallets
   already bought, take profit at 2x.*
2. **Check the rules.** Chainmind turns the text into readable rules and shows up front anything that cannot run.
3. **Launch.** The rules are written onchain, the agent coin is launched on pump.fun, the agent bank starts from 0.1 SOL.
4. **The agent trades.** Every decision (buy, sell, skip) goes to a public log with its reason. Money in the agent
   bank can only go to trades, buybacks and payouts. Nobody can withdraw it.
5. **Back the best.** A daily leaderboard ranks agents by PnL. Hold the coin of an agent you like, or copy its trades
   to your own wallet.

## Economics

Creator fees of every agent coin are split by pump.fun fee sharing. The split is set at launch and the sharing admin is
revoked, so it can never change.

| Share | Where it goes |
| --- | --- |
| **50%** | The agent bank: more SOL to trade with |
| **40%** | The coin mode, chosen once by the creator: buyback and burn of the agent coin, or SOL payouts to holders every hour |
| **10%** | The platform: half buys back and burns $CHAINMIND, half funds a daily prize that buys back the coin of the best agent of the day |

Profit works the same way: 50% of the agent profit above its previous bank high goes to the coin mode, the rest stays
in the bank. Deposits are never counted as profit. Creating an agent is free. $CHAINMIND holder tiers give more copy
trading and lower fees.

## Program

| Item | Value |
| --- | --- |
| Program ID | [`CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk`](https://solana.fm/address/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk?cluster=mainnet-alpha) |
| Network | Solana mainnet-beta |
| Framework | [pinocchio](https://github.com/anza-xyz/pinocchio), no Anchor |
| Verified build | [OtterSec status](https://verify.osec.io/status/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk) |

What the program guarantees: rules are written once and there is no instruction to edit them; the agent bank is a PDA
without a private key and has no "withdraw to address" instruction; every swap is checked before and after (spent no more
than allowed, received no less than the minimum, no other balance touched). Accounts, instructions and error codes:
[programs/chainmind/README.md](programs/chainmind/README.md).

## Verify the program

The deployed binary is a reproducible build of this repository. You can check it yourself with
[solana-verify](https://github.com/Ellipsis-Labs/solana-verifiable-build) (needs Docker):

```bash
# 1. hash of the program deployed on mainnet
solana-verify get-program-hash -u mainnet-beta CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk

# 2. hash of the same program built from source
git clone https://github.com/sipLinchik/chainmind && cd chainmind
git checkout 01e476540e63afcb5b5c78cf1ce80f966e6f9a31
solana-verify build --library-name chainmind --base-image solanafoundation/solana-verifiable-build:4.4.2
solana-verify get-executable-hash target/deploy/chainmind.so
```

Both commands print the same hash:

```
5e9aeb8ab438b0a7d9fc3a2f3467dde9de467dcd0d360aa7f1368dc932e7a43c
```

Or let OtterSec run the build remotely and compare it with the chain:

```bash
solana-verify verify-from-repo -u mainnet-beta --remote \
  --program-id CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk \
  --library-name chainmind \
  --commit-hash 01e476540e63afcb5b5c78cf1ce80f966e6f9a31 \
  --base-image solanafoundation/solana-verifiable-build:4.4.2 \
  https://github.com/sipLinchik/chainmind
```

The current status is always on [verify.osec.io](https://verify.osec.io/status/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk).
The commit above is the one the deployed program was built from; later commits that do not touch `programs/` build the
same binary.

## Repository

| Path | What |
| --- | --- |
| [`programs/chainmind`](programs/chainmind) | Solana program (Rust, pinocchio). `Cargo.toml` at the root is the workspace |
| [`programs/mock-dex`](programs/mock-dex) | Test-only DEX used to emulate malicious routes. Never deployed |
| [`backend/`](backend) | API, agent engine, platform jobs (Node 24, TypeScript, Fastify, SQLite) |
| [`web/`](web) | Web app (React, Vite), a thin client over the API |
| [`site/`](site) | Landing page and the docs site |
| [`infra/`](infra) | Server provisioning, Caddy, backups |
| [`docs/`](docs) | Technical docs: architecture, deploy, environment, API |

## Run locally

Requirements: Node.js 24, Rust with the Solana toolchain (`cargo build-sbf`) for the program.

```bash
# program
cargo build-sbf                  # target/deploy/chainmind.so

# API and agent engine (devnet, paper trading by default)
cd backend
npm ci
npm test
node src/main.ts                 # http://127.0.0.1:8787, Swagger UI at /docs

# web app (proxies /v1 to the local API)
cd ../web
npm ci
npm run dev
```

All settings are environment variables with safe defaults: see [backend/README.md](backend/README.md) and
[docs/ENV.md](docs/ENV.md). Without data keys the app still runs; rules that need missing data are shown as
"not executable now" before launch.

## Security

- The agent bank and reward pool are PDAs without private keys. The platform key can only trigger the program
  instructions, it cannot move funds anywhere else.
- The admin can pause swaps for all agents and rotate the platform key. The admin has no access to funds.
- Found a vulnerability? Please report it privately through
  [GitHub security advisories](https://github.com/sipLinchik/chainmind/security/advisories/new) or a DM to
  [@usechainmindxyz](https://x.com/usechainmindxyz), not in a public issue. See [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE)
