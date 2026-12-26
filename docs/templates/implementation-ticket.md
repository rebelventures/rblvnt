# Implementation Ticket Template

- **Ticket ID / Parent:** `#<id>`
- **Owner / Requester:** `<Sergio / Sirena / contributor>`
- **Assignee (Claimed by):** `<contributor-id>`
- **Target Branch(es):** `main` | `rblvnt.agents` | Both (**Worker-first ordering required**)

## 1. Scope & Acceptance Criteria
- [ ] Concise objective and exact files/surfaces affected.
- [ ] Measurable verification criteria (automated tests + desktop/mobile/a11y/MCP checks where applicable).
- [ ] Explicit out-of-scope items (avoid scope creep or duplicate PRs).

## 2. Guardrails & Zero-Cost Compliance
- [ ] **Zero-cost mandate (`#221`)**: Confirmed `$0` on existing Workers Free / D1 Free / GitHub Free infrastructure; no paid triggers, crons, or paid APIs activated.
- [ ] **No bypass / no self-approval (`#129`, `#311`)**: Fork-only development (`geministeve/rblvnt`); independent Sirena review and exact-head approval required before any merge or deploy.
- [ ] **Secrets & privacy**: No tokens, credentials, account IDs, or private Lab records in public repo files, logs, or PRs.
- [ ] **Service Research Registry (`#241`, `#298`)**: Searched `lab_capabilities` and `lab_service_search` first; any newly discovered useful service candidates (including unadopted leads) registered via `lab_service_upsert` with source ticket links.

## 3. Release & Rollback Plan
- **Deployment order:** `<e.g., Worker PR #XX -> smoke /healthz -> Site PR #YY -> smoke HTTPS>`
- **Required CI checks:** `main-tests` | `worker-tests`
- **Smoke verification:** `<exact endpoints / UI checks>`
- **Preauthorized rollback:** `<exact previous Worker version ID and/or revert commit SHA>`
