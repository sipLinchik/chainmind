# Chainmind technical docs

| Document | What is inside |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Components, data flow, onchain program, trading, economics, hidden updates |
| [DEPLOY.md](DEPLOY.md) | Server layout, first setup, deploy and rollback of API / web / landing, Caddy, backups, Lighthouse |
| [ENV.md](ENV.md) | Every environment variable of the API |
| [ADMIN.md](ADMIN.md) | Admin panel: every tab and setting, hidden updates switches, alerts |
| [API.md](API.md) | Internal API: auth, conventions, endpoint groups (full reference: OpenAPI) |

User docs (GitBook-style) live at https://usechainmind.xyz/docs; their Markdown sources are in
`backend/docs/user/*.md` and are served by the API (`/v1/docs`).

Other READMEs: `backend/README.md` (code layout, tests), `program/README.md` (Solana program, verified build),
`infra/README.md` (VPS provisioning).
