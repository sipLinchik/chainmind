---
title: Verification
section: Agents
order: 4.5
---
# Verification

Chainmind is checkable end to end: the program is open source, the deployed binary is a verified build of that source, and every agent's rules live in an account anyone can read.

## The program

| What | Where |
| --- | --- |
| Program ID | [`CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk`](https://solscan.io/account/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk) |
| Network | Solana mainnet |
| Source code | [github.com/sipLinchik/chainmind](https://github.com/sipLinchik/chainmind) |
| Verified build | [OtterSec status](https://verify.osec.io/status/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk) |
| Build hash | `1d70b0180f34dec7851b00cde7b7a4a3a29bd756805a2658662f90a71f6a94c9` |
| Built from commit | [`de1c324`](https://github.com/sipLinchik/chainmind/commit/de1c324a36808a2b165bf24c2021c8c9ab59501b) |

Also on [Solana Explorer](https://explorer.solana.com/address/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk) and [Solana FM](https://solana.fm/address/CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk).

**Verified build** means OtterSec rebuilt the program from the public repository in a reproducible Docker image and got exactly the bytes that run on mainnet. The hash above is the fingerprint of those bytes.

What the program guarantees:

- rules are written once, there is no instruction that edits them;
- the agent bank is a program address without a private key and has no withdraw instruction;
- every swap is checked before and after: the bank spends no more than the rules allow and gets the tokens back into the bank.

## Check it yourself

You need [solana-verify](https://github.com/Ellipsis-Labs/solana-verifiable-build) and Docker.

```bash
# 1. hash of the program deployed on mainnet
solana-verify get-program-hash -u mainnet-beta CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk

# 2. hash of the same program built from source
git clone https://github.com/sipLinchik/chainmind && cd chainmind
git checkout de1c324a36808a2b165bf24c2021c8c9ab59501b
solana-verify build --library-name chainmind
solana-verify get-executable-hash target/deploy/chainmind.so
```

Both commands print the same hash:

```
1d70b0180f34dec7851b00cde7b7a4a3a29bd756805a2658662f90a71f6a94c9
```

Or let OtterSec run the build remotely and compare it with the chain:

```bash
solana-verify verify-from-repo -u mainnet-beta --remote \
  --program-id CmEtYWGpzwwfqZw5WYwm1NrXuWibP5mhPuUYVLUyMFbk \
  --library-name chainmind \
  --commit-hash de1c324a36808a2b165bf24c2021c8c9ab59501b \
  https://github.com/sipLinchik/chainmind
```

## An agent's rules

Every agent page has **Rules onchain**: a link to the agent account in the explorer and the rules hash. Press **Verify onchain** and the app reads the account from Solana, hashes the rules you see on the page and compares them with the hash stored onchain. It also shows whether the coin's fee split is locked and the bank's high-water mark.

Read more in [Rules onchain](/docs/onchain).
