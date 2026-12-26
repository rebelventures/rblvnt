## Summary
- **Lab Ticket(s):** `#<id>`
- **Target Branch & Order:** `main` | `rblvnt.agents` (maintain **Worker-first** ordering when paired)
- **Exact Head SHA for Review:** `<40-char SHA>`

## Verification
- [ ] Automated tests added/updated and passing (`main-tests` / `worker-tests` in Node 24; PowerShell tests where applicable).
- [ ] No merge conflicts against target branch (`mergeable: true`).
- [ ] Checked desktop/mobile/accessibility/asset integrity or MCP/UI role parity (as applicable).

## Guardrails Checklist (#129, #211, #221, #311)
- [ ] **Fork-only & least privilege**: Submitted from isolated fork; no `.github/workflows/`, ruleset, repo-settings, DNS, or secret changes.
- [ ] **Independent exact-head approval**: Requires independent Sirena review and approval on the exact head SHA (no self-approval, no bypasses; any new commit invalidates prior approval).
- [ ] **Zero-cost billing safeguard (`#221`)**: Preserves `$0` infrastructure; no paid services, paid triggers, or unverified external spend enabled.
- [ ] **No secrets or private data**: Zero tokens, credentials, account IDs, or private Lab entries in diff, tests, or comments.
- [ ] **Rollback plan documented**:
  - Previous known-good Worker version ID / `main` commit SHA: `<fill in>`
  - Post-deploy smoke verification: `<fill in>`
  - Escalation trigger: Stop and roll back immediately on failed smoke check, SHA drift, or unexpected billing/permission change.
