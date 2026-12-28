# Spoolman AMS Sync

[![Test and publish](https://github.com/bencouture/spoolman-ams-sync/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/bencouture/spoolman-ams-sync/actions/workflows/build.yml) · [Quick start](#quick-start) · [Unraid](#unraid) · [Sign in with Bambu](#sign-in-with-bambu)

**Load an RFID tagged roll into your Bambu Lab AMS and print as usual.** Spoolman AMS Sync adds the roll to [Spoolman](https://github.com/DonutFab/Spoolman) and subtracts the estimated grams you use as you print.

Move a roll to another slot or printer and it keeps the same Spoolman record. The app reads the roll’s RFID tag, so you never have to assign slots by hand. It skips rolls without a readable ID.

**No Home Assistant or extra services required.** Use it with Spoolman and your Bambu AMS. One small Docker container runs in the background, and you can close the browser once you’ve signed in.

![Status page with two connected AMS units and eight rolls. Green PLA Basic has 624 g left in slot 1 of AMS 1.](docs/status.png)

*The screenshots use the app’s own pages with test data.*

## Quick start

You’ll need Docker, a running Spoolman server, and a printer linked to your Bambu account. Enable RFID reading and **Update remaining capacity** on the printer.

Run this on the computer where you’ll open the browser. Replace `http://192.168.1.10:8000` with the address Docker can use to reach Spoolman. The app assumes HTTP if you omit the scheme; include `https://` for HTTPS. Leave off `/api/v1`. If Spoolman runs on the same computer, use its LAN address because `localhost` inside the container points to the container itself.

```sh
docker run -d --name spoolman-ams-sync --restart unless-stopped \
  -e SPOOLMAN_URL=http://192.168.1.10:8000 \
  -e ADMIN_ORIGIN=http://127.0.0.1:8080 \
  -e ADMIN_BIND=0.0.0.0 \
  -p 127.0.0.1:8080:8080 \
  -v ams-accounts:/data \
  ghcr.io/bencouture/spoolman-ams-sync:latest
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080) using that exact address. [Unlock the page and sign in](#sign-in-with-bambu).

> [!IMPORTANT]
> Run one copy per Spoolman inventory. Turn off other tools that subtract filament for the same prints so you don’t count usage twice.

### Unraid

<details>
<summary>Use the Unraid template instead of the Docker command</summary>

Use the [Unraid template](spoolman-ams-sync.xml). Fill in **Spoolman URL** and give the configured user write access to the appdata directory. The advanced **User ID** and **Group ID** settings default to 99 and 100; existing files must be accessible to the selected user.

Start the container and open its **WebUI** at your server’s IP address on port **3030**. If you change the port, update **Console origin** to match. For a hostname, enter the exact browser origin without a trailing slash.

Use this HTTP setup only on a trusted network. Anyone who can read the traffic can see your sign-in code and session cookie.

</details>

## Sign in with Bambu

### 1. Unlock the local page

Open the container logs in Unraid or run this command.

```sh
docker logs spoolman-ams-sync
```

Find the latest line containing `operator_secret`. Copy the value of `secret` without the quotes, paste it into **Operator secret**, and click **Unlock accounts**. This key opens your local settings. Keep the logs private.

<img src="docs/unlock.png" width="432" alt="Operator sign-in with the Operator secret field and Unlock accounts button">

### 2. Ask Bambu for a code

Check that Spoolman shows **Connected**, then click **Add Bambu account**. Choose your account’s region and enter your Bambu email address. The display name is optional. Click **Send sign-in code**.

<img src="docs/login.png" width="432" alt="Add Bambu account with Global selected and a sample email address">

### 3. Enter the code

Check your email and enter the code within five minutes. If you used a mainland China phone number, check your text messages instead. Click **Verify**. You can request another code after a minute.

<img src="docs/verify.png" width="432" alt="Verify sign-in with an example six-digit email code and the Resend code option">

### Check your first roll

Look for **Connected** next to your printer’s serial number. Match a slot’s color to a roll in your AMS, then open Spoolman and look for that spool. You don’t need to start a print.

Click **Lock** or close the tab. Sync keeps running. The app checks managed sessions at startup and daily. Once a token is older than seven days, it requests a new session using a Bambu sign-in ticket. It verifies the same account, reads the printer list and checks for a later expiry before replacing the saved token. The app discards the previous token locally without revoking it at Bambu. If renewal fails, sync keeps using the current session while valid and retries the next day or later if rate limited. Use **Renew now** to try manually.

## What happens when you swap rolls?

In the first screenshot, the green PLA sits in slot 1 of AMS 1. After the swap, you’ll find it in slot 4 of AMS 2 where the yellow PLA used to be. The green roll still has **624 g** left. **Loaded** shows when you put it in the new slot. **First seen** tells you when Spoolman first recorded it.

![After the swap, yellow PLA has 912 g in AMS 1 and green PLA has 624 g in AMS 2.](docs/swap.png)

## How accurate are the weights?

For cloud prints, the app uses the slicer’s weight estimate for each tray. If a print needs 40 g and gets a quarter of the way through, the app subtracts about 10 g. If it finishes, it subtracts the other 30 g. If you cancel, Spoolman keeps the last estimate.

For multicolor jobs, the app applies the same progress percentage to each roll. That can throw off the estimate if you stop early and one color only appears near the end.

> [!NOTE]
> Send prints through Bambu Cloud with AMS slots mapped for the most reliable tracking. The app can miss usage on SD card prints or jobs without tray weights. It can’t recover a print that ran entirely while sync was offline.

<details>
<summary>How the app matches existing spools and sets starting weights</summary>

The app looks up each roll’s unique ID in Spoolman’s `tag` field. It creates that field if needed and recognizes existing SpoolmanSync tags. It leaves archived spools alone and reports duplicate tags. If you entered a spool by hand without a tag, the app may create a second record.

For new rolls, the app uses the AMS weight in grams when available. Otherwise it uses the remaining percentage and roll capacity, or assumes a full roll if it has no reading. It looks up filament details locally with [bambu-filaments](https://github.com/bencouture/bambu-filaments).

In cloud mode, later AMS readings don’t overwrite print deductions. The app saves progress in Spoolman’s `ams_usage` field so it can resume after a restart. If a starting weight was too low, correct it in Spoolman.

</details>

## Setup and troubleshooting

<details>
<summary>Spoolman won’t connect, or a roll is missing</summary>

- **Spoolman disconnected**. Check that the container can reach `SPOOLMAN_URL` and write to Spoolman.
- **No printers discovered**. Check the account region and make sure the printer appears in that Bambu account. Discovery repeats every two minutes. Allow outbound HTTPS and MQTT over TLS on TCP port 8883.
- **Missing roll**. Check that the printer reads the RFID tag. The app requests a fresh status report every minute. Check the container logs for duplicate tags or Spoolman errors.
- **Shared printer**. Only one account tracks it at a time. That account needs access to the cloud print task to read its weights.

</details>

<details>
<summary>Backups, updates, and account access</summary>

Keep the `ams-accounts` volume when you replace the container. Back up all of `/data` together. Anyone with both `key` and `accounts.enc` can read the saved accounts. If you previously set `DATA_KEY_FILE`, keep the original mount or copy that key to `/data/key` before startup.

Your session expires an hour after you unlock the page. You can find the same unlock secret in the startup logs after a restart. **Remove** deletes the local credentials and leaves your Spoolman history and Bambu access intact.

For remote access, use a private HTTPS reverse proxy. Set `ADMIN_ORIGIN` to the exact browser origin without a trailing slash. Preserve Host and Origin and enable WebSockets for `/live`. With host networking, omit `ADMIN_BIND` to keep the page on loopback. Keep the console and metrics off the public internet.

</details>

<details>
<summary>Run locally without Bambu Cloud</summary>

On Linux, enable LAN MQTT access on your printer. Set `BAMBU_ACCESS_CODE` in your shell to the printer’s LAN access code. Use this command in place of the quick start.

```sh
docker run -d --name spoolman-ams-sync --restart unless-stopped \
  -e SPOOLMAN_URL=http://192.168.1.10:8000 \
  -e BAMBU_HOST=192.168.1.20 -e BAMBU_ACCESS_CODE \
  ghcr.io/bencouture/spoolman-ams-sync:latest
```

Replace both addresses. Local mode skips the account page and uses the printer’s remaining weight or calibrated percentage. Small prints may take a while to show up. Your firmware must allow local status requests.

For LAN discovery, omit `BAMBU_HOST` and add `--network host`. Allow UDP ports 1990 and 2021 and TCP port 8883. A single access code applies to every discovered printer. For multiple printers, use `BAMBU_ACCESS_CODES` instead with a JSON map such as `{"01P123456789012":"12345678","01P123456789013":"87654321"}`. Restrict metrics port 9464 to your trusted network.

</details>

<details>
<summary>Use a Bambu Cloud token without the account page</summary>

Keep `SPOOLMAN_URL` and replace the quick start’s admin settings, port mapping, and volume with `-e BAMBU_TOKEN`. Export your raw token in the shell first, without a Bearer prefix. For mainland China, add `-e BAMBU_REGION=cn`. Keep the token private and recreate the container with a new one when it expires.

</details>

## Footprint and testing

The Alpine Linux image runs as user ID 99 and group ID 100 by default on x86-64 and ARM64. Set `PUID` and `PGID` to use different IDs; the selected user needs access to `/data` and any existing files there. The local x86-64 build of v1.0.6 took about 190 MB on disk. Spoolman holds the inventory, so you don’t need another database.

[GitHub Actions](.github/workflows/build.yml) runs the [test suite](test/) on every push and pull request. At v1.0.6, all 35 tests passed with 97.9% line coverage in a local run. Tests use a local MQTT broker over TLS and simulate the Bambu Cloud and Spoolman APIs. The [container check](.github/smoke.sh) signs in with a test account and restarts the container to check that it remembers the account. It also checks metrics and clean shutdown. Passing builds publish to [GHCR](https://github.com/bencouture/spoolman-ams-sync/pkgs/container/spoolman-ams-sync). Main publishes `latest` and a commit SHA tag. The first main build for a new version also publishes that version and a matching Git tag. Branch builds publish `<version>-<branch>`, replacing characters Docker tags do not allow, such as `/`, with `-`. Branch names that differ only by those characters share an image tag.

The version lives in `package.json` and `package-lock.json`. Update it with `npm version <version> --no-git-tag-version`, and move the relevant [changelog](CHANGELOG.md) entries into a dated release section when releasing. Use a new version for each release.

The app uses unofficial Bambu Cloud endpoints that can change. Two consecutive ticket exchanges succeeded with a Global account. Mainland China renewal remains unverified.

<details>
<summary>Run the checks or collect metrics</summary>

With Node.js 24, OpenSSL, and Docker installed, run these commands from the repository root.

```sh
npm ci --ignore-scripts
npm test
docker build -t sync .
sh .github/smoke.sh
```

For Prometheus, add `-p 127.0.0.1:9464:9464` to the quick start and scrape `http://127.0.0.1:9464/metrics`. Set `METRICS_PORT` to change the internal port.

</details>

## Credits

AGPL-3.0-only. Adapted from Ben Couture's [RFID work in SpoolmanSync](https://github.com/bencouture/SpoolmanSync/tree/reconcile-loaded-rfid-spools) and its MIT-licensed helpers (see LICENSE-SpoolmanSync). The [Bambu Studio printer trust bundle](https://github.com/bambulab/BambuStudio/blob/f75448910c279287556ff8347606c87138c22347/resources/cert/printer.cer) is distributed as printer.pem. Independent community project.
