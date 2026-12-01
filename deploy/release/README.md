# Mission Control — Release Deploy

Bundle-based deployment that avoids running `npm install` on the customer box.
Pairs with `npm run build:release` which produces
`dist/mission-control-vX.Y.Z-linux-x64.tar.gz`.

## Layout

```
~/mission-control/                      # install prefix
├── current → versions/vX.Y.Z           # atomic symlink
└── versions/
    ├── vX.Y.Z/                         # tarball contents (server.js, .next/, node_modules/, …)
    │   ├── .env.local  → ../../~/.mission-control/.env.local   (symlink)
    │   └── data/       → ~/.mission-control/data               (symlink)
    └── vX.Y.(Z-1)/                     # previous version, kept for rollback

~/.mission-control/                     # persistent state (never wiped on upgrade)
├── .env.local                          # AUTH_PASSWORD, AUTH_SECRET, OPENCLAW_TOKEN, …
├── data/                               # morning-report output, backups
├── db.sqlite                           # Drizzle-managed
└── gateway-device-key.pem              # Ed25519 device identity
```

An upgrade switches the `current` symlink with a same-directory rename and
starts the service on the new target. Rolling back uses the same operation
with the previous version as the target.

## First-time install

`npm run build:release` writes the tarball and its installer files to `dist/`.

```
dist/
├── install.sh                                  # run this
├── upgrade.sh                                  # (reference; also shipped inside tarball)
├── swap-symlink.sh                              # used by install.sh and upgrade.sh
├── mission-control.service.tmpl                 # used by install.sh
├── install-logrotate.sh and logrotate templates
└── mission-control-v0.1.0-linux-x64.tar.gz
```

On the customer box, put the tarball and installer files in the same directory and run:

```bash
bash install.sh mission-control-v0.1.0-linux-x64.tar.gz
```

What the script does:

1. Verifies `node >= 20` is on `PATH`.
2. Extracts the tarball to `~/mission-control/versions/vX.Y.Z/`.
3. Generates `~/.mission-control/.env.local` (random password + HMAC secret,
   auto-detects OpenClaw gateway token from `~/.openclaw/openclaw.json` if
   present) — `chmod 600`.
4. Symlinks `.env.local` and `data/` inside the versioned dir to the state dir.
5. Installs a systemd user unit at `~/.config/systemd/user/mission-control.service`,
   enables it, starts it, `loginctl enable-linger` so it survives logout.
6. Waits for `/api/health` to come up (30s), then prints URL + password.

Override paths:

```bash
PREFIX=/opt/mission-control STATE=/var/lib/mission-control bash install.sh …
```

## Upgrade (CLI)

```bash
bash ~/mission-control/current/install/upgrade.sh \
     ~/downloads/mission-control-v0.1.1-linux-x64.tar.gz
```

Flow:

1. Extract new version to `versions/vNEW/`.
2. Symlink `.env.local`, `data/` (state-dir pointers identical to install).
3. Stop the service and atomically replace `current` with the new symlink.
4. `systemctl --user start mission-control`.
5. Poll `/api/health` until `{"version":"NEW"}` responds (default 60s timeout).
6. On timeout → roll `current` back + restart.
7. Prune — keep the 3 most recent versions in `versions/` (override with
   `KEEP_VERSIONS=5`).

The UI upgrade flow (planned) will call the same logic from an API route
instead of the shell, so the install/upgrade semantics stay in one place.

## Rollback (manual)

```bash
# List installed versions
ls ~/mission-control/versions/

# Swap back to a previous version
bash ~/mission-control/current/install/swap-symlink.sh \
     ~/mission-control/versions/v0.1.0 ~/mission-control/current
systemctl --user restart mission-control
```

## Uninstall

```bash
systemctl --user disable --now mission-control
rm ~/.config/systemd/user/mission-control.service
systemctl --user daemon-reload
rm -rf ~/mission-control                    # removes the code
# State is kept at ~/.mission-control/ — delete manually if you want a full wipe:
# rm -rf ~/.mission-control
```

## Service control

```bash
systemctl --user status  mission-control
systemctl --user restart mission-control
systemctl --user stop    mission-control
tail -f ~/.mission-control/logs/mission-control.log
```

Application output goes to that file (`StandardOutput=append:` in the unit),
not the journal — `journalctl --user -u mission-control` only shows start/stop
lines. The file is rotated by the `mission-control-logrotate.timer` user unit
(hourly size check, 20M × 5, gzip, `copytruncate`), installed by
`install-logrotate.sh` from both `install.sh` and `upgrade.sh`.
