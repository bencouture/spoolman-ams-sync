# Handoff for multi-account Bambu Cloud sign-in

**Starting point**  [v1.0.3](https://github.com/bencouture/spoolman-ams-sync/tree/v1.0.3) · `8239196` · Node 24 · 13 passing tests. This document describes the next implementation. The released app still takes one manually supplied cloud token.

## Outcome

An operator starts Docker with a Spoolman URL, a persistent data volume and a private admin endpoint. They open one small page, sign into one or more Bambu Cloud accounts, complete any MFA challenges and close the page. Account discovery, RFID spool creation, per-print usage tracking and **actual early token renewal** continue unattended across restarts. Printers stay online. No Home Assistant, LAN-only mode, manual tray assignments or browser left running.

Keep the UI focused on accounts and read-only printer status. Use Node's HTTP server, a small HTML page and local CSS/JS. No inventory editor, print controls, remote scripts, frontend build pipeline or separate database service.

## Renewal is a release requirement

**Request fresh credentials while at least 50% of the current access token's original lifetime remains.** Start at 25% elapsed (75% remaining). This proposed margin leaves time for retries and MFA. A successful account lookup, MQTT reconnect, expiry check or unchanged credential with unchanged expiry never counts as renewal.

1. At issuance record the provider's issue and expiry times, or receipt time and authoritative lifetime in seconds. Calculate lifetime once. Persist absolute UTC deadlines per account alongside credentials. Do not reset age on restart or on a successful API read. Use an earlier refresh-credential deadline if applicable. Treat decoded token claims only as scheduling hints, never as proof of authentication.
2. Schedule a **real renewal request** for issue time plus 0.25 × lifetime. Use small earlier-only jitter across accounts. For a 24-hour token issued at 00:00, request by 06:00 and aim to have a replacement verified before 12:00. Repeat for every replacement. Check due work at startup, after sleep and on a short periodic timer independent of discovery and UI requests. If overdue, try immediately. Report an already missed half-life deadline honestly.
3. Make one attempt at a time per account across timers, manual renewal, REST failures and MQTT reconnects. Apply a request timeout. Retry transient failures with jittered backoff starting at one minute, capped at 15 minutes and shortened for short lifetimes. Honor Retry-After. Escalate visibly by 40% elapsed if still unsuccessful. Record a missed deadline at 50%, continue safe retries while valid and keep other accounts running.
4. Require evidence of a newly issued session with a later expiry. Confirm region and UID against the provider. Persist rotated credentials and timestamps atomically before discarding the old session. Rebuild that account's HTTP client, task cache and MQTT credentials, then request fresh printer snapshots. Reject stale results after sign-out, reauthentication or account replacement. Never reuse a consumed rotating refresh credential.
5. If renewal is unsupported, returns an unchanged expiry or requires MFA, show **Sign in again** immediately with the reason and remaining time. Keep using the existing access token while accepted. Never log out a working account just because refresh returned 401. Stop repeated invalid refresh requests. If access itself is revoked or expires, suspend only that account. No automatic password replay, repeated OTP messages or container restart.
6. For imported tokens of unknown age, attempt renewal immediately if supported. Otherwise request interactive sign-in and show “Renewal timing unknown”. Never invent a three-month lifetime or claim the 50% target was met. Static environment credentials remain operator-managed unless explicitly imported.

### Establish provider support first

Use an authorized test account for a controlled sign-in and early renewal before promising unattended renewal. Record only sanitized response shapes, status codes, time units and expiry changes. Verify global and mainland China separately. Do not use production credentials in CI.

- [OpenBambuAPI cloud HTTP notes](https://github.com/Doridian/OpenBambuAPI/blob/main/cloud-http.md#post-v1user-serviceuserrefreshtoken) describe POST `/v1/user-service/user/refreshtoken` and warn about persistent 401s and identical access/refresh tokens. This community report needs live verification.
- [ha-bambulab cloud client](https://github.com/greghesp/ha-bambulab/blob/80ec47e01a3cb49101543add4aa51ffcf5b9169a/custom_components/bambu_lab/pybambu/bambu_cloud.py) and [endpoint definitions](https://github.com/greghesp/ha-bambulab/blob/80ec47e01a3cb49101543add4aa51ffcf5b9169a/custom_components/bambu_lab/pybambu/const.py) illustrate direct success, email verification and authenticator challenges. Use them as protocol references only. Do not introduce Home Assistant as a dependency.

Prefer a supported delegated authorization flow if available. If there is no working provider-supported renewal path, document that blocker and mark automatic renewal incomplete. Ship the independent UI, MFA, multi-account and early reauthentication work with an explicit limitation. Do not substitute polling or silently extend local expiry dates.

## Operator experience

- Show an empty state with **Add Bambu account**. Choose global or mainland China, optionally give the account a display name, and start sign-in. Preserve the token setup path for headless installs.
- Follow the provider's actual challenge. Support direct success, email verification codes and authenticator MFA. Preserve leading zeros. Keep challenge state server-side, bound to one operator session, account attempt and region. Expire and consume it once. Allow cancel, retry and explicit resend with cooldown. Never send a code merely because a page opened or a timer fired.
- Each account card shows a masked identity, region, state, token lifetime remaining, next renewal attempt, last successful renewal, last sync and printers with connection status. Offer **Renew now**, **Sign in again** and confirmed **Remove**. Distinguish provider outage, rate limit, invalid credentials, failed challenge, unsupported renewal and expired session. Keep errors actionable and sanitized.
- Add account B without interrupting A. Reauthenticating the same region and stable provider UID replaces its session. Reject a different UID in a reauthentication flow and offer Add instead. Removal stops that account's jobs and connections and deletes its stored secrets. Preserve all Spoolman inventory and usage history. Distinguish local removal from provider revocation.
- Use labeled inputs, keyboard navigation, focus on the current challenge, accessible status announcements and mobile layouts. Never return provider tokens, passwords, MFA secrets, cookies or raw upstream responses to the page.

## Integration map

| Existing code | Required change |
| --- | --- |
| `main.js`, `service.js:start` | Add a deliberate UI-enabled cloud mode that can start with zero accounts. Keep existing `BAMBU_TOKEN` and `BAMBU_REGION` deployments working. Preserve local discovery and `BAMBU_HOST` as separate alternatives. Avoid silently entering LAN mode when the last cloud account is removed. |
| `cloud.js:cloudApi` | The token is captured in a closure. Give each account its own region, HTTP client, task cache, abort signal and credential generation. Keep login, challenge and renewal calls separate from authenticated resource requests. Return typed, sanitized errors with status and retry delay. |
| `service.js:discover`, `printer` | Replace the single account's printer map with account-specific discovery and one active subscription per physical serial. Reconcile the union of successful discoveries. An outage is not an empty account. Keep the current eligible owner of a shared printer, then choose another bound account deterministically if it leaves. Surface shared ownership and missing task access. |
| `cloud.js:track`, `service.js:receive` | Keep task lookups scoped to the owning account and matched to serial and task. Fence late messages from superseded clients. Preserve progress through credential rotation. Never let a second account charge the same print. |
| `inventory.js` | Keep one serialized writer for the shared Spoolman instance. Preserve RFID `tag` identity and the existing atomic `ams_usage` plus remaining-weight update. Keep physical spool and print identity independent of account ID. |
| `Dockerfile`, `.dockerignore`, README, workflow | The image runs as `node` and uses an explicit file allowlist. Include UI assets, document a writable persistent mount, secure port binding, upgrades and recovery. Extend the container smoke test. Keep existing public multi-architecture publishing and tags. |

During shutdown stop new sign-ins, discovery and renewal timers first. Abort outstanding auth requests, finish or roll back durable state changes, close admin and MQTT connections and preserve the bounded Spoolman drain. Deleting an account or rotating credentials must invalidate pending callbacks even if the HTTP response arrives later.

## Protect the admin surface

- Keep the admin listener separate from Prometheus on 9464. Publish the UI only on host loopback by default, for example `127.0.0.1:8080:8080` with Docker bridge networking. Bind the process itself to loopback under host networking. Require operator authentication before setup or account changes. Document HTTPS for remote use and avoid trusting arbitrary forwarded headers.
- Use a distinct operator secret supplied by a mounted file or equivalent. Use short-lived server-side sessions, HttpOnly and SameSite cookies, Secure cookies over HTTPS, CSRF and origin checks, request-size limits, rate limits, no-store responses and a restrictive content security policy. Accept credentials only in request bodies. Allowlist provider hosts by region. Keep TLS validation enabled.
- Persist only necessary session credentials and scheduling metadata in a private volume. Use atomic writes, restrictive file permissions and authenticated encryption with a separately mounted key. Never persist passwords, OTPs or challenge secrets. On missing keys, corrupt data or failed writes, preserve existing files and show a recoverable error. Keep secrets out of Git, images, telemetry, exceptions and backups of unencrypted data.
- Expose aggregate counts of account states, renewal outcomes, missed half-life deadlines and the minimum time to expiry. Use bounded labels. Exclude account identifiers and token values. Log actual renewal attempts and successes separately from routine discovery.

## Acceptance tests

Use `node:test`, a controllable clock and local provider, MQTT and Spoolman doubles. Extend `test/sync.test.js` or split out focused auth tests. Keep the existing 13 tests passing.

- [ ] Direct login, email code and authenticator MFA succeed. Wrong, expired, replayed and cross-session codes fail safely. Cover cancel, cooldown, unsupported challenge and region isolation.
- [ ] At 25% elapsed the fake provider receives a renewal POST without any UI traffic. Assert a later expiry, durable rotation, new REST and MQTT credentials and a second scheduled renewal. Verify ordinary successful GETs do not move deadlines.
- [ ] Cover startup before and after the target, missed halfway deadline, clock jumps, short and unknown lifetimes, unchanged expiry, 401 with still-working access, 429, timeout, 5xx, revoked access, malformed responses and concurrent triggers.
- [ ] Two accounts operate simultaneously. Test duplicate sign-in, shared serial, independent outages, account removal during renewal, stale responses and ownership transfer halfway through a multi-tray print. Assert one deduction per spool and no cross-account task data.
- [ ] Restart the container with the same volume and verify automatic reconnect without login. Test key loss, interrupted writes, sign-out persistence, graceful shutdown and compatibility with environment-only and LAN configurations.
- [ ] Test unauthorized access, CSRF, malicious display names, oversized requests and redaction using sentinel secrets. Check rendered HTML, logs, metrics and persisted files. Exercise the setup flow in a browser at desktop and mobile widths.
- [ ] Run `npm ci && npm test`, `git diff --check`, Docker build and smoke checks. Verify a real early renewal and uninterrupted print against authorized hardware before reporting full support. Clearly separate simulated results from live evidence in the release notes.
