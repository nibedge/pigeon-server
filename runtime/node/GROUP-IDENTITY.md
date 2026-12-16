# Mainland personal accounts and group verification

This is the candidate implementation for assessment. It is not a regulatory conclusion or permission to open the service. International deployments without `Env.SECURITY` keep their existing behavior.

## Capabilities and switches

`GET /service-capabilities` reports `identity_verification_scope: "group"`, `identity_verification: "mobile_phone"`, `identity_verification_enabled`, `groups_enabled`, `registration_enabled`, and the current `policy_version` (`cn-2026-11-20-v2`). A missing scope in an older server means account-wide verification. Each of the three runtime switches defaults to false. Enabling identity verification without a configured provider makes startup fail; configuring credentials alone does not enable it.

Personal registration accepts the existing device fields plus `privacy_version`, `accept_privacy: true`, and `accept_apns: true`. No phone proof is required. Personal Webhooks, monitoring and multiple devices on the same account use ordinary account credentials. The account's accepted policy and APNs consent are stored in `account_controls`; provisioning or missing controls cannot publish.

## Existing-account verification

All three endpoints require the existing account's Bearer secret:

1. `POST /account/{id}/identity/sms` with `{phone, privacy_version, accept_privacy, accept_apns}` returns `{challenge_id, expires_in, retry_after}`.
2. `POST /account/{id}/identity/verify` with `{challenge_id, code}` returns `{identity_token, expires_in: 600}`.
3. `POST /account/{id}/identity` with `{identity_token}` returns `{verified, suspended, method, verified_at, phone_suffix, policy_version}` directly in `data`, with optional fields matching the account snapshot.

Challenges and proofs bind the account, `purpose=group_access`, and policy version. Codes are verified by the configured provider and are not persisted. Phone verification proves control of the number, not a person's name or identity document. Legacy `/identity/sms` and `/identity/verify` may still issue `registration_token` for a new account while the corresponding switches are enabled. Legacy registration proofs cannot upgrade an existing account, and group proofs cannot create an account.

Proof consumption and a pending identity are committed atomically before the completion audit. An audit failure leaves group permission disabled; a retry of the same proof for the same account may finish the pending bind. No compensation deletes the pre-existing business account or releases the proof for another account. Deletion invalidates scoped challenges/proofs and prevents a pending bind from activating.

## Group boundaries

Group creation, private-to-group conversion, invitation management, joining, group actions and actual cross-account delivery require active verified accounts. The owner must be eligible as well as the actor. Groups only receive: members cannot publish to a group, the retired member-message route answers 403 `group_messages_retired` before authentication, and every delivery is authorized as the owner. Immediately before dispatch, recipients are reloaded and intersected with current membership and account controls. External sending keys grant automation access to the owner's channel; they do not identify the natural person holding a key.

A channel is treated as a group if its persistent scope is `group`, its group flag is set, a legacy member-send flag is still set, or it contains another account. Member sending is retired and nothing sets that flag any more; it is read only so that old records stay classified as groups, and turning the retired switch off clears it without lowering scope. Group scope cannot be downgraded by clearing client flags or by a stale update. Converting a personal channel rotates its main sending key and invalidates its existing sending tokens. The app must refresh its snapshot after conversion or invitation creation, and integrations must use newly issued group credentials. A credential captured before conversion cannot silently acquire a larger audience. Recurring notifications preserve the original scope; old personal reminders cannot expand to a new group. Callback records also preserve scope, preventing an earlier personal callback from receiving subsequent group events.

Authenticated invitation preview remains available without phone verification; joining checks both parties under the storage mutation lock. Reporting, blocking, leaving and account deletion are not restricted by the phone-verification gate. Account suspension still prevents publication and sensitive changes. Network calls are outside storage locks.

## Migration and restore

The security database authenticates its encryption sentinel before migration to schema version 2. Existing identities create account-control rows preserving suspension and deletion state. Missing controls on a version-2 database are not silently reconstructed as anonymous accounts. Legacy pending proofs have no new policy binding and therefore fail the current-policy check. Migrated controls do not invent a new policy acceptance; new registrations record the current acceptance explicitly.

Anonymous accounts use the same independent encrypted, fsynced deletion ledger as verified accounts. A restore must reconcile the latest independent ledger, remove business accounts, mark controls deleted, invalidate scoped challenges/proofs and retain `RESTORE_REVIEW_REQUIRED`. Restoring a backup does not authorize reopening or bypass review. Schema-version-1 code is not a safe rollback after migration; retain the pre-migration snapshot and perform an explicit closed-service restore/reconciliation if rollback is necessary.

## Verification limits

Automated tests use synthetic accounts, synthetic signing keys and injected SMS/APNs/callback transports. They exercise authorization, races, proof separation, recipient filtering, migration and encrypted restore. They do not establish real provider delivery, regulatory acceptance, or readiness to enable public registration or groups. Production remains subject to operational review and the separate regulatory process.
