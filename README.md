# Spoolman AMS Sync

**Touch-free filament tracking for Spoolman and Bambu Lab AMS.** Load a tagged roll, close the lid and get back to printing. Your inventory follows the roll, even when it moves to another slot or printer.

Spoolman AMS Sync finds printers linked to your Bambu Cloud account or advertised on your LAN, reads every reported AMS tray and creates missing Bambu Lab vendors, filaments and spools. It recognizes rolls already loaded at startup. No Home Assistant, scanner or tray assignment screen.

## Managed Bambu Cloud accounts (unreleased)

Build the working tree locally. Use one process per Spoolman inventory. Stop any previous sync container before switching. Keep the generated files outside the checkout and **reuse them on upgrades**. Run the setup commands once on a Docker host with OpenSSL.

```sh
docker build -t ams-managed .
dir="$HOME/.config/spoolman-ams-sync"
mkdir -m 700 -p "$dir"
chmod 700 "$dir"
(umask 077; set -C; openssl rand -hex 32 > "$dir/operator" && openssl rand -hex 32 > "$dir/key")
# The node user in the image must be able to read each mounted file.
# These files stay inside the private directory on the host.
chmod 444 "$dir/operator" "$dir/key"
docker volume create ams-accounts
```

Start the container with a trusted Spoolman URL reachable from Docker.

```sh
docker run -d --name spoolman-ams-sync --restart unless-stopped \
  -e SPOOLMAN_URL=http://192.168.1.10:8000 \
  -e ADMIN_ORIGIN=http://127.0.0.1:8080 -e ADMIN_BIND=0.0.0.0 \
  -e ADMIN_SECRET_FILE=/operator -e DATA_KEY_FILE=/key \
  -v "$dir/operator:/operator:ro" -v "$dir/key:/key:ro" \
  -v ams-accounts:/data -p 127.0.0.1:8080:8080 \
  -p 127.0.0.1:9464:9464 ams-managed
```

Open [the private console](http://127.0.0.1:8080) using that exact host. Unlock with the contents of the operator file. Choose **Add Bambu account** and select the correct region. Enter your Bambu email address or mainland China phone number. Leave the password blank to request an email or SMS code, or enter your Bambu password and follow the verification prompt.

If Bambu's website is missing the required CSRF cookie, the app requests a new email or SMS code automatically. If Cloudflare blocks authenticator verification, choose **Use email instead** or **Use SMS instead**. Enter the newly delivered code. Resends require an explicit click and a minute between requests. Challenges expire in five minutes. **Lock** ends the 15-minute operator session. Closing the page leaves synchronization running. **Remove** deletes local account credentials without revoking provider access or changing inventory or print history.

Setting `ADMIN_ORIGIN` selects managed cloud mode even with zero accounts. Omit token and LAN settings. `ADMIN_PORT` defaults to 8080. On host networking **omit ADMIN_BIND** to keep the listener on loopback. For remote use put a trusted HTTPS reverse proxy in front of the private listener, preserve Host and Origin and set `ADMIN_ORIGIN` to the exact external HTTPS origin without a trailing slash. Forwarded headers are ignored. Never expose the listener or metrics to the public internet.

Accounts are stored in `DATA_DIR` (default /data) as an atomically replaced, AES-256-GCM encrypted file. Keep the data volume writable by the image's node user (UID 1000). Back up the volume and the 32-byte hex key separately. To upgrade, recreate the container using the same mounts. To change the operator secret, replace that file and recreate the container. For a storage warning, check permissions and restore the original key and intact volume before restarting. With an unrecoverable key or damaged file, retain the old volume and start with a fresh volume and new key, then sign in again. Passwords, verification codes and operator sessions are never stored on disk by the app.

### Renewal and release status

**Automatic renewal is incomplete pending live provider verification.** [OpenBambuAPI](https://github.com/Doridian/OpenBambuAPI/blob/main/cloud-http.md#post-v1user-serviceuserrefreshtoken) reports persistent refresh rejections. Neither global nor mainland China sign-in, rotation or uninterrupted hardware printing has been verified here. The local tests simulate both regions, email and authenticator challenges, two successive rotations, shared-printer transfers and container restart. Before release, verify each region with an authorized test account and a real print spanning renewal. Record only status codes, field names, time units and expiry changes.

For a known lifetime the app schedules a refresh POST just before 25% elapsed, flags unresolved renewal at 40% and records a missed deadline at 50%. Restart and discovery preserve absolute deadlines. A changed access token must pass regional UID verification and have a later expiry when the prior expiry is known. Unknown-age credentials trigger an immediate attempt when possible. Watch for **Sign in again** if credentials are missing, rejected, unchanged, require MFA or an interrupted request may have consumed a rotating token. A working access token continues until revoked or expired. Safe retries use backoff and respect Retry-After. No automatic password or code replay.

One account owns each shared printer subscription until it loses eligibility. A discovery outage preserves existing bindings. A replacement owner must have access to the matching cloud task for usage tracking. Monitor `ams_accounts` by state, `ams_renewals_total` by result (including missed), and `ams_min_expiry_seconds` (-1 if unknown). A renewal attempt and a verified replacement produce separate log events.

## Headless Bambu Cloud with a static token

**Keep your printer online.** Set your Spoolman URL and a Bambu Cloud access token. The container discovers your account’s printers and subscribes to status reports over TLS. No LAN-only mode, printer IP, LAN access code or host networking is needed.

Use a current access token from your own authenticated Bambu account. Supply the raw token without a Bearer prefix. Treat it like a password. This mode leaves credential renewal to the operator. Replace expired tokens and recreate the container if the logs show authentication failures.

```sh
export SPOOLMAN_URL=http://192.168.1.10:8000
read -rs -p 'Bambu Cloud access token: ' BAMBU_TOKEN
export BAMBU_TOKEN
docker run -d --name spoolman-ams-sync -p 127.0.0.1:9464:9464 \
  -e SPOOLMAN_URL -e BAMBU_TOKEN \
  ghcr.io/bencouture/spoolman-ams-sync:latest
docker logs -f spoolman-ams-sync
```

Look for `cloud_printer`, `connected` and `created` events. Account discovery repeats every two minutes. Allow outbound HTTPS and MQTT over TLS (TCP 8883). Spoolman remains on your network. The integration uses unofficial Bambu Cloud endpoints that can change.

### How print usage works

For a cloud print, the service matches the printer serial and task ID to the slicer's per-tray weights. A 40 g print at 25% productive progress deducts an estimated 10 g. If it finishes, only the remaining 30 g is deducted. A failed job retains its last observed usage. Preparation progress is excluded when detected. Multi-material progress is proportional per tray, so short or interrupted prints are approximate.

The Spoolman `ams_usage` text field records the latest task and progress with the weight in a single update. Repeat reports and restarts can resume that task. AMS estimates initialize new rolls in cloud mode. They never overwrite print deductions. Unmapped trays, SD card jobs, prints missed entirely while offline and tasks without cloud weights cannot reliably be charged. There is no historical backfill or separate print-history database.

## Optional local mode

Omit `BAMBU_TOKEN` and `ADMIN_ORIGIN` and use `--network host -e SPOOLMAN_URL -e BAMBU_ACCESS_CODE` on Linux instead of the cloud run options. Enable LAN MQTT access, RFID reading and **Update remaining capacity**. This mode tracks reported remaining grams or calibrated percentages. It does not use cloud task data. Firmware must permit local status reports and the `pushall` status request.

With only `SPOOLMAN_URL`, the service lists discovered LAN printers in the logs. Discovery cannot supply the access code. Add credentials and recreate the container once.

| Environment variable | Purpose |
| --- | --- |
| `SPOOLMAN_URL` | Required base URL, without `/api/v1`. Use a trusted server with write access. |
| `BAMBU_TOKEN` | Bambu Cloud access token. Use alone without local printer settings. |
| `BAMBU_REGION` | Cloud region, `global` (default) or `cn`. |
| `BAMBU_ACCESS_CODE` | Default code for **every** discovered printer. Use only on a trusted single-printer network. |
| `BAMBU_ACCESS_CODES` | JSON map, e.g. `{"01P123456789012":"12345678","01P123456789013":"87654321"}`. Omit the default code to restrict connections to listed serials. |
| `BAMBU_HOST` | Optional single IP or hostname. Disables discovery and requires `BAMBU_ACCESS_CODE`. The TLS certificate supplies the serial. |
| `METRICS_PORT` | Prometheus HTTP port, default 9464. Restrict access to your monitoring network. |

LAN discovery listens on UDP 1990 and 2021 and joins 239.255.255.250. Allow TCP 8883 to printers. Across VLANs or Docker bridge networks, use `-e BAMBU_HOST=printer.local` (or an IP) with a resolvable address. Replace `--network host` with `-p 9464:9464` for bridge mode. LAN TLS uses Bambu's printer CA bundle and checks the advertised serial.

## What gets tracked

- A nonzero 32-digit hexadecimal `tray_uuid` identifies a physical roll. Untagged and unidentified trays are skipped. Two identical untagged rolls cannot be distinguished automatically.
- Spoolman keeps the identity in its `tag` text extra field, created automatically. Existing SpoolmanSync tags work. Archived spools stay archived. Duplicate tags trigger an error. Untagged inventory cannot be matched reliably and may get a new record.
- [bencouture/bambu-filaments](https://github.com/bencouture/bambu-filaments) resolves product families and variant colors offline. Reported RGB takes priority. Unknown profiles need a reported material and color. New profiles assume 1.75 mm diameter and use estimated material density.
- Reported grams take priority over calibrated remaining percentage. Percentage uses nominal capacity, falling back to filament weight or 1 kg. Without a reading, a new spool starts full. In local mode small prints may take time to register.
- Weight only decreases. Repeated reports and retries cannot double-count a print. An erroneous low reading needs a correction in Spoolman after the sensor settles. Run one writer per inventory and disable overlapping usage trackers. No changes to tray assignments or locations.

The service requests a snapshot on connection and every minute, and processes incoming tagged tray reports between snapshots. MQTT retries every 15 seconds. A failed API call is retried on a subsequent report. SIGTERM and SIGINT stop intake and allow up to 7.5 seconds for the active sync.

## Operations and development

JSON logs go to stdout. Scrape `/metrics` for `ams_print_grams_total`, `ams_connected_printers`, `ams_sync_total` by action, `ams_errors_total` by source and `ams_last_sync_seconds`. If connected but no spools appear, verify RFID and remaining capacity settings, then check the logs for API errors.

Use Node 24 and OpenSSL. Run `npm ci && npm test` for coverage, including local UDP, a temporary TLS MQTT broker and simulated Bambu Cloud and Spoolman APIs. Build locally with `docker build -t spoolman-ams-sync .` and substitute that image in the command above.

Every push and pull request runs tests and a Docker smoke check. Successful main pushes publish linux/amd64 and linux/arm64 images to GHCR with latest, commit SHA and `v1.0.<run number>` tags and create the matching Git tag.

## Credits

AGPL-3.0-only. Adapted from Ben Couture's [RFID work in SpoolmanSync](https://github.com/bencouture/SpoolmanSync/tree/reconcile-loaded-rfid-spools) and its MIT-licensed helpers (see LICENSE-SpoolmanSync). The [Bambu Studio printer trust bundle](https://github.com/bambulab/BambuStudio/blob/f75448910c279287556ff8347606c87138c22347/resources/cert/printer.cer) is distributed as printer.pem. Independent community project.
