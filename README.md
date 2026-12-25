# Spoolman AMS Sync

**Touch-free filament tracking for Spoolman and Bambu Lab AMS.** Load a tagged roll, close the lid and get back to printing. Your inventory follows the roll, even when it moves to another slot or printer.

Spoolman AMS Sync finds Bambu printers on your LAN, reads every reported AMS tray and creates missing Bambu Lab vendors, filaments and spools. It recognizes rolls already loaded at startup. No Home Assistant, Bambu Cloud login, scanner, database volume or tray assignment screen.

## Start in Docker

Enable LAN MQTT access on your printer and find the LAN access code in its network settings. Enable RFID reading and **Update remaining capacity** for percentage tracking. Firmware must permit local status reports and the `pushall` status request.

On Linux, point the container at your Spoolman server and pass the printer code from your environment.

```sh
export SPOOLMAN_URL=http://192.168.1.10:8000
read -rs -p 'Printer LAN access code: ' BAMBU_ACCESS_CODE
export BAMBU_ACCESS_CODE
docker run -d --name spoolman-ams-sync --network host \
  -e SPOOLMAN_URL -e BAMBU_ACCESS_CODE \
  ghcr.io/bencouture/spoolman-ams-sync:latest
docker logs -f spoolman-ams-sync
```

Discovery reveals addresses and serials. It cannot supply the access code. With only `SPOOLMAN_URL`, the service lists discovered printers in the logs without connecting. Add credentials and recreate the container once. Look for `connected` and `created` events, then check Spoolman.

| Environment variable | Purpose |
| --- | --- |
| `SPOOLMAN_URL` | Required base URL, without `/api/v1`. Use a trusted server with write access. |
| `BAMBU_ACCESS_CODE` | Default code for **every** discovered printer. Use only on a trusted single-printer network. |
| `BAMBU_ACCESS_CODES` | JSON map, e.g. `{"01P123456789012":"12345678","01P123456789013":"87654321"}`. Omit the default code to restrict connections to listed serials. |
| `BAMBU_HOST` | Optional single IP or hostname. Disables discovery and requires `BAMBU_ACCESS_CODE`. The TLS certificate supplies the serial. |
| `METRICS_PORT` | Prometheus HTTP port, default 9464. Restrict access to your monitoring network. |

Discovery listens on UDP 1990 and 2021 and joins 239.255.255.250. Allow TCP 8883 to printers. Across VLANs or Docker bridge networks, use `-e BAMBU_HOST=printer.local` (or an IP) with a resolvable address. Replace `--network host` with `-p 9464:9464` for bridge mode. TLS uses Bambu's printer CA bundle and checks the advertised serial.

## What gets tracked

- A nonzero 32-digit hexadecimal `tray_uuid` identifies a physical roll. Untagged and unidentified trays are skipped. Two identical untagged rolls cannot be distinguished automatically.
- Spoolman keeps the identity in its `tag` text extra field, created automatically. Existing SpoolmanSync tags work. Archived spools stay archived. Duplicate tags trigger an error. Untagged inventory cannot be matched reliably and may get a new record.
- [bencouture/bambu-filaments](https://github.com/bencouture/bambu-filaments) resolves product families and variant colors offline. Reported RGB takes priority. Unknown profiles need a reported material and color. New profiles assume 1.75 mm diameter and use estimated material density.
- Reported grams take priority over calibrated remaining percentage. Percentage uses nominal capacity, falling back to filament weight or 1 kg. Without a reading, a new spool starts full. Usage follows AMS estimates, so small prints may take time to register. There is no per-job attribution.
- Weight only decreases. Repeated reports and retries cannot double-count a print. An erroneous low reading needs a correction in Spoolman after the sensor settles. Run one writer per inventory and disable overlapping usage trackers. No changes to tray assignments or locations.

The service requests a snapshot on connection and every minute, and processes incoming tagged tray reports between snapshots. MQTT retries every 15 seconds. A failed API call is retried on a subsequent report. SIGTERM and SIGINT stop intake and allow up to 7.5 seconds for the active sync.

## Operations and development

JSON logs go to stdout. Scrape `/metrics` for `ams_connected_printers`, `ams_sync_total` by action, `ams_errors_total` by source and `ams_last_sync_seconds`. If connected but no spools appear, verify RFID and remaining capacity settings, then check the logs for API errors.

Use Node 24 and OpenSSL. Run `npm ci && npm test` for coverage, including local UDP, a temporary TLS MQTT broker and a simulated Spoolman API. Build locally with `docker build -t spoolman-ams-sync .` and substitute that image in the command above.

Every push and pull request runs tests and a Docker smoke check. Successful main pushes publish linux/amd64 and linux/arm64 images to GHCR with latest, commit SHA and v1.0.<run number> tags and create the matching Git tag.

## Credits

AGPL-3.0-only. Adapted from Ben Couture's [RFID work in SpoolmanSync](https://github.com/bencouture/SpoolmanSync/tree/reconcile-loaded-rfid-spools) and its MIT-licensed helpers (see LICENSE-SpoolmanSync). The [Bambu Studio printer trust bundle](https://github.com/bambulab/BambuStudio/blob/f75448910c279287556ff8347606c87138c22347/resources/cert/printer.cer) is distributed as printer.pem. Independent community project.
