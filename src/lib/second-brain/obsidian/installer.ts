import { execFileSync } from 'child_process'
import { setTimeout as delay } from 'node:timers/promises'
import crypto from 'crypto'
import { getObsidianConfig, setObsidianConfig } from './config'
import { getCouchdbAptSuite } from './couchdb-apt-suite'
import { couchdbRequest } from './couchdb-http'
import { isCouchDBServiceActive } from './service-manager'
import os from 'os'
import path from 'path'
import fs from 'fs'
import { sseEncode, createSSEStream } from '@/lib/headless-vnc'
import type { InstallEvent, SSECommand } from '@/lib/headless-vnc/sse-stream'
import { resolveHome, generatePassword } from '@/lib/headless-vnc'

export type InstallTarget = 'obsidian' | 'couchdb' | 'headless-deps'

export interface ObsidianDeb {
  version: string
  url: string
}

/** Obsidian ships mobile builds from the same repo as desktop ones, so
 * `/releases/latest` can be an APK-only release with no .deb at all (v1.13.8
 * was exactly that). Walk the releases newest-first and take the first one
 * that actually publishes an amd64 .deb, using the asset's own URL instead of
 * reconstructing a filename. */
export function pickObsidianDesktopDeb(releases: unknown): ObsidianDeb | null {
  if (!Array.isArray(releases)) return null
  for (const rel of releases) {
    if (!rel || typeof rel !== 'object') continue
    const r = rel as { tag_name?: unknown; prerelease?: unknown; assets?: unknown }
    if (r.prerelease === true) continue
    if (typeof r.tag_name !== 'string' || !Array.isArray(r.assets)) continue
    const asset = (r.assets as Array<{ name?: unknown; browser_download_url?: unknown }>).find(
      (a) =>
        typeof a?.name === 'string' &&
        /^obsidian_.+_amd64\.deb$/i.test(a.name) &&
        typeof a.browser_download_url === 'string',
    )
    if (!asset) continue
    return {
      version: r.tag_name.replace(/^v/, ''),
      url: asset.browser_download_url as string,
    }
  }
  return null
}

// Pinned last resort: used only when the releases API is unreachable or rate
// limited (unauthenticated GitHub allows 60 req/h per IP). Known to exist.
const FALLBACK_DEB: ObsidianDeb = {
  version: '1.13.7',
  url: 'https://github.com/obsidianmd/obsidian-releases/releases/download/v1.13.7/obsidian_1.13.7_amd64.deb',
}

function getLatestObsidianDeb(): ObsidianDeb {
  try {
    const out = execFileSync(
      'curl',
      [
        '-sfL',
        '-H',
        'Accept: application/vnd.github+json',
        'https://api.github.com/repos/obsidianmd/obsidian-releases/releases?per_page=20',
      ],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
    )
    const picked = pickObsidianDesktopDeb(JSON.parse(out))
    if (picked) return picked
  } catch {}
  return FALLBACK_DEB
}

/** Generate openbox rc.xml that maximizes all windows by default */
function writeOpenboxConfig(): void {
  const openboxDir = path.join(os.homedir(), '.config/openbox')
  fs.mkdirSync(openboxDir, { recursive: true })
  const rcXml = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <applications>
    <!-- Maximize all windows by default for headless VNC -->
    <application class="*">
      <maximized>yes</maximized>
      <decor>no</decor>
    </application>
  </applications>
  <theme>
    <name>Clearlooks</name>
    <titleLayout>NLIMC</titleLayout>
  </theme>
  <desktops>
    <number>1</number>
  </desktops>
</openbox_config>
`
  fs.writeFileSync(path.join(openboxDir, 'rc.xml'), rcXml)
}

/** Generate all systemd unit files for headless environment */
function writeHeadlessUnits(unitDir: string, locale: string = 'zh-TW'): void {
  const display = getObsidianConfig('display')
  const resolution = getObsidianConfig('resolution')
  const vncPort = getObsidianConfig('vnc_port')
  const websockifyPort = getObsidianConfig('websockify_port')
  const homeDir = os.homedir()
  const passwdFile = path.join(homeDir, '.vnc/passwd-obsidian')

  const xvfbUnit = `[Unit]
Description=Xvfb virtual framebuffer

[Service]
ExecStart=/usr/bin/Xvfb ${display} -extension GLX -screen 0 ${resolution}x16
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`

  const openboxUnit = `[Unit]
Description=Openbox window manager
After=xvfb.service

[Service]
Type=simple
Environment=DISPLAY=${display}
ExecStart=/usr/bin/openbox --config-file ${homeDir}/.config/openbox/rc.xml
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`

  const obsidianUnit = `[Unit]
Description=Obsidian (headless via Xvfb)
After=openbox.service

[Service]
Type=simple
Environment=DISPLAY=${display}
Environment=ELECTRON_OZONE_PLATFORM_HINT=auto
Environment=GTK_USE_PORTAL=0
Environment=XDG_CURRENT_DESKTOP=X-Generic
Environment=GTK_MODULES=
ExecStart=obsidian --no-sandbox --disable-features=UsePortalFileChooser --lang=${locale}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`

  const x11vncUnit = `[Unit]
Description=x11vnc VNC server
After=xvfb.service

[Service]
Type=simple
ExecStart=/usr/bin/x11vnc -display ${display} -rfbport ${vncPort} -rfbauth ${passwdFile} -forever -shared -localhost
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`

  const websockifyUnit = `[Unit]
Description=websockify VNC to WebSocket bridge
After=x11vnc.service

[Service]
Type=simple
ExecStart=/usr/bin/websockify --web /usr/share/novnc ${websockifyPort} 127.0.0.1:${vncPort}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`

  fs.writeFileSync(path.join(unitDir, 'xvfb.service'), xvfbUnit)
  fs.writeFileSync(path.join(unitDir, 'openbox.service'), openboxUnit)
  fs.writeFileSync(path.join(unitDir, 'obsidian-headless.service'), obsidianUnit)
  fs.writeFileSync(path.join(unitDir, 'x11vnc.service'), x11vncUnit)
  fs.writeFileSync(path.join(unitDir, 'websockify.service'), websockifyUnit)
}

export function installObsidian(locale: string = 'zh-TW'): ReadableStream<Uint8Array> {
  const homeDir = os.homedir()
  const unitDir = path.join(homeDir, '.config/systemd/user')
  const obsidianDeb = getLatestObsidianDeb()

  // Auto-generate VNC password if not set
  let vncPassword = getObsidianConfig('vnc_password')
  if (!vncPassword) {
    vncPassword = generatePassword(16)
    setObsidianConfig('vnc_password', vncPassword)
  }

  const passwdFile = path.join(homeDir, '.vnc/passwd-obsidian')

  fs.mkdirSync(unitDir, { recursive: true })
  fs.mkdirSync(path.join(homeDir, '.vnc'), { recursive: true })

  writeOpenboxConfig()
  writeHeadlessUnits(unitDir, locale)

  // Display number (":5" → "5") for stale X-lock cleanup on reinstall.
  const displayNum = getObsidianConfig('display').replace(/^:/, '')

  const commands = [
    { label: 'Installing Xvfb, openbox, x11vnc, websockify and dependencies', cmd: 'sudo', args: ['apt', 'install', '-y', 'xvfb', 'openbox', 'x11vnc', 'websockify', 'novnc', 'xdg-utils', 'libnotify4', 'libnss3', 'libsecret-1-0'] },
    { label: `Downloading Obsidian v${obsidianDeb.version}`, cmd: 'wget', args: ['-q', '--show-progress', '-O', '/tmp/obsidian.deb', obsidianDeb.url] },
    // Use `apt install <file>` so missing runtime libraries are auto-resolved;
    // `dpkg -i` alone fails on the first missing dependency and leaves the
    // system in a half-installed state.
    { label: 'Installing Obsidian', cmd: 'sudo', args: ['apt-get', 'install', '-y', '/tmp/obsidian.deb'] },
    { label: 'Reloading systemd user daemon', cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
    // Idempotency: a prior uninstall can leave these units in a failed /
    // start-limit state and a stale Xvfb display lock, which makes the
    // `enable --now` below silently refuse to start (reinstall hangs). Clear
    // both before (re)starting the VNC stack.
    { label: 'Clearing stale service state', cmd: 'systemctl', args: ['--user', 'reset-failed', 'xvfb.service', 'openbox.service', 'obsidian-headless.service', 'x11vnc.service', 'websockify.service'], optional: true },
    { label: 'Removing stale X display lock', cmd: 'rm', args: ['-f', `/tmp/.X${displayNum}-lock`, `/tmp/.X11-unix/X${displayNum}`], optional: true },
    { label: 'Enabling and starting Xvfb', cmd: 'systemctl', args: ['--user', 'enable', '--now', 'xvfb.service'] },
    { label: 'Enabling and starting Openbox', cmd: 'systemctl', args: ['--user', 'enable', '--now', 'openbox.service'] },
    { label: 'Enabling and starting Obsidian', cmd: 'systemctl', args: ['--user', 'enable', '--now', 'obsidian-headless.service'] },
    { label: 'Setting VNC password', cmd: 'x11vnc', args: ['-storepasswd', vncPassword, passwdFile] },
    { label: 'Enabling and starting x11vnc', cmd: 'systemctl', args: ['--user', 'enable', '--now', 'x11vnc.service'] },
    { label: 'Enabling and starting websockify', cmd: 'systemctl', args: ['--user', 'enable', '--now', 'websockify.service'] },
    { label: 'Enabling login linger', cmd: 'sudo', args: ['loginctl', 'enable-linger', os.userInfo().username] },
  ]

  const stream = createSSEStream(commands, { name: 'Obsidian 安裝' })
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let hadError = false
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        if (!hadError) {
          registerObsidianVault(resolveHome(getObsidianConfig('vault_path')))
          // Restart Obsidian so it picks up the registered vault
          try { execFileSync('systemctl', ['--user', 'restart', 'obsidian-headless.service'], { timeout: 10000 }) } catch {}
          setObsidianConfig('installed', 'true')
        }
        controller.close()
        return
      }
      if (value && decoder.decode(value, { stream: true }).includes('"type":"error"')) {
        hadError = true
      }
      controller.enqueue(value)
    },
  })
}

/** Install only headless deps (Xvfb, openbox, x11vnc, websockify) + systemd services when Obsidian is already installed */
export function installHeadlessDeps(locale: string = 'zh-TW'): ReadableStream<Uint8Array> {
  const homeDir = os.homedir()
  const unitDir = path.join(homeDir, '.config/systemd/user')

  let vncPassword = getObsidianConfig('vnc_password')
  if (!vncPassword) {
    vncPassword = generatePassword(16)
    setObsidianConfig('vnc_password', vncPassword)
  }

  const passwdFile = path.join(homeDir, '.vnc/passwd-obsidian')

  fs.mkdirSync(unitDir, { recursive: true })
  fs.mkdirSync(path.join(homeDir, '.vnc'), { recursive: true })

  writeOpenboxConfig()
  writeHeadlessUnits(unitDir, locale)

  // Display number (":5" → "5") for stale X-lock cleanup on reinstall.
  const displayNum = getObsidianConfig('display').replace(/^:/, '')

  const commands = [
    { label: 'Installing Xvfb, openbox, x11vnc, websockify and dependencies', cmd: 'sudo', args: ['apt', 'install', '-y', 'xvfb', 'openbox', 'x11vnc', 'websockify', 'novnc', 'xdg-utils', 'libnotify4', 'libnss3', 'libsecret-1-0'] },
    { label: 'Reloading systemd user daemon', cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
    // Idempotency: clear failed/start-limit state + stale X display lock before
    // (re)starting the VNC stack (see the main install for details).
    { label: 'Clearing stale service state', cmd: 'systemctl', args: ['--user', 'reset-failed', 'xvfb.service', 'openbox.service', 'obsidian-headless.service', 'x11vnc.service', 'websockify.service'], optional: true },
    { label: 'Removing stale X display lock', cmd: 'rm', args: ['-f', `/tmp/.X${displayNum}-lock`, `/tmp/.X11-unix/X${displayNum}`], optional: true },
    { label: 'Enabling and starting Xvfb', cmd: 'systemctl', args: ['--user', 'enable', '--now', 'xvfb.service'] },
    { label: 'Enabling and starting Openbox', cmd: 'systemctl', args: ['--user', 'enable', '--now', 'openbox.service'] },
    { label: 'Setting VNC password', cmd: 'x11vnc', args: ['-storepasswd', vncPassword, passwdFile] },
    { label: 'Enabling and starting x11vnc', cmd: 'systemctl', args: ['--user', 'enable', '--now', 'x11vnc.service'] },
    { label: 'Enabling and starting websockify', cmd: 'systemctl', args: ['--user', 'enable', '--now', 'websockify.service'] },
    { label: 'Enabling login linger', cmd: 'sudo', args: ['loginctl', 'enable-linger', os.userInfo().username] },
  ]

  const stream = createSSEStream(commands, { name: 'Obsidian 執行環境安裝' })
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let hadError = false
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        if (!hadError) {
          registerObsidianVault(resolveHome(getObsidianConfig('vault_path')))
          try { execFileSync('systemctl', ['--user', 'restart', 'obsidian-headless.service'], { timeout: 10000 }) } catch {}
          setObsidianConfig('installed', 'true')
        }
        controller.close()
        return
      }
      if (value && decoder.decode(value, { stream: true }).includes('"type":"error"')) {
        hadError = true
      }
      controller.enqueue(value)
    },
  })
}

/** Ensure openbox service and config exist for existing installations that predate the openbox integration */
export function ensureOpenboxSetup(): boolean {
  const homeDir = os.homedir()
  const unitDir = path.join(homeDir, '.config/systemd/user')
  const openboxServicePath = path.join(unitDir, 'openbox.service')
  const openboxConfigPath = path.join(homeDir, '.config/openbox/rc.xml')

  let changed = false

  if (!fs.existsSync(openboxConfigPath)) {
    writeOpenboxConfig()
    changed = true
  }

  if (!fs.existsSync(openboxServicePath)) {
    const display = getObsidianConfig('display')
    const openboxUnit = `[Unit]
Description=Openbox window manager
After=xvfb.service

[Service]
Type=simple
Environment=DISPLAY=${display}
ExecStart=/usr/bin/openbox --config-file ${homeDir}/.config/openbox/rc.xml
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`
    fs.mkdirSync(unitDir, { recursive: true })
    fs.writeFileSync(openboxServicePath, openboxUnit)
    changed = true
  }

  // Also update obsidian-headless.service to depend on openbox instead of xvfb
  const obsidianServicePath = path.join(unitDir, 'obsidian-headless.service')
  if (fs.existsSync(obsidianServicePath)) {
    const content = fs.readFileSync(obsidianServicePath, 'utf8')
    if (content.includes('After=xvfb.service') && !content.includes('After=openbox.service')) {
      fs.writeFileSync(obsidianServicePath, content.replace('After=xvfb.service', 'After=openbox.service'))
      changed = true
    }
  }

  if (changed) {
    try { execFileSync('systemctl', ['--user', 'daemon-reload'], { timeout: 5000 }) } catch {}
  }

  return changed
}

/** Update the --lang flag of the Obsidian systemd unit and restart it.
 *  Best-effort: no-ops if the unit doesn't exist yet. */
export function setObsidianLocale(locale: string): { updated: boolean } {
  if (!/^[a-zA-Z-]{2,10}$/.test(locale)) {
    throw new Error('Invalid locale')
  }
  const unitPath = path.join(os.homedir(), '.config/systemd/user/obsidian-headless.service')
  if (!fs.existsSync(unitPath)) return { updated: false }

  const current = fs.readFileSync(unitPath, 'utf8')
  const updated = current.includes('--lang=')
    ? current.replace(/--lang=[a-zA-Z-]+/, `--lang=${locale}`)
    : current.replace(
        /(ExecStart=obsidian [^\n]*)/,
        (m) => `${m} --lang=${locale}`,
      )

  if (updated === current) return { updated: false }

  fs.writeFileSync(unitPath, updated, 'utf8')
  try { execFileSync('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 }) } catch {}
  try { execFileSync('systemctl', ['--user', 'restart', 'obsidian-headless.service'], { timeout: 15000 }) } catch {}
  return { updated: true }
}

/** Register a vault path in ~/.config/obsidian/obsidian.json so Obsidian opens it on launch */
export function registerObsidianVault(vaultPath: string): void {
  const configPath = path.join(os.homedir(), '.config/obsidian/obsidian.json')
  let config: { vaults: Record<string, { path: string; ts: number; open: boolean }> } = { vaults: {} }

  try {
    const raw = fs.readFileSync(configPath, 'utf8')
    config = JSON.parse(raw)
  } catch {}

  // Check if vault already registered
  const alreadyRegistered = Object.values(config.vaults).some(v => v.path === vaultPath)
  if (alreadyRegistered) return

  // Generate a random 16-char hex id (same format Obsidian uses)
  const id = crypto.randomBytes(8).toString('hex')
  config.vaults[id] = { path: vaultPath, ts: Date.now(), open: true }

  // Ensure directory exists
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  // Ensure vault directory exists
  fs.mkdirSync(vaultPath, { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify(config), 'utf8')
}

export function uninstallObsidian(deleteData = false): ReadableStream<Uint8Array> {
  const homeDir = os.homedir()
  const unitDir = path.join(homeDir, '.config/systemd/user')
  const couchdbMethod = getObsidianConfig('couchdb_install_method')
  const dataDir = resolveHome(getObsidianConfig('couchdb_data_dir'))
  const etcDir = path.resolve(`${dataDir}/../couchdb-etc`)

  const commands: { label: string; cmd: string; args: string[]; optional?: boolean }[] = [
    { label: 'Stopping websockify', cmd: 'systemctl', args: ['--user', 'stop', 'websockify.service'] },
    { label: 'Stopping x11vnc', cmd: 'systemctl', args: ['--user', 'stop', 'x11vnc.service'] },
    { label: 'Stopping Obsidian', cmd: 'systemctl', args: ['--user', 'stop', 'obsidian-headless.service'] },
    { label: 'Stopping Openbox', cmd: 'systemctl', args: ['--user', 'stop', 'openbox.service'], optional: true },
    { label: 'Stopping Xvfb', cmd: 'systemctl', args: ['--user', 'stop', 'xvfb.service'] },
    { label: 'Disabling websockify', cmd: 'systemctl', args: ['--user', 'disable', 'websockify.service'] },
    { label: 'Disabling x11vnc', cmd: 'systemctl', args: ['--user', 'disable', 'x11vnc.service'] },
    { label: 'Disabling Obsidian', cmd: 'systemctl', args: ['--user', 'disable', 'obsidian-headless.service'] },
    { label: 'Disabling Openbox', cmd: 'systemctl', args: ['--user', 'disable', 'openbox.service'], optional: true },
    { label: 'Disabling Xvfb', cmd: 'systemctl', args: ['--user', 'disable', 'xvfb.service'] },
  ]

  if (couchdbMethod === 'docker') {
    commands.push(
      { label: 'Stopping CouchDB container', cmd: 'sudo', args: ['docker', 'stop', 'couchdb-for-ols'], optional: true },
      { label: 'Removing CouchDB container', cmd: 'sudo', args: ['docker', 'rm', 'couchdb-for-ols'], optional: true },
    )
    if (deleteData) {
      commands.push(
        { label: 'Removing CouchDB data files', cmd: 'sudo', args: ['rm', '-rf', dataDir, etcDir] },
      )
    }
  } else if (couchdbMethod === 'apt') {
    commands.push(
      { label: 'Stopping CouchDB service', cmd: 'sudo', args: ['systemctl', 'stop', 'couchdb'], optional: true },
      { label: 'Removing CouchDB package', cmd: 'sudo', args: ['apt', 'remove', '-y', 'couchdb'] },
    )
    if (deleteData) {
      commands.push(
        { label: 'Removing CouchDB data files', cmd: 'sudo', args: ['rm', '-rf', '/var/lib/couchdb'] },
      )
    }
  }

  if (deleteData) {
    const obsidianConfigDir = path.join(homeDir, '.config/obsidian')
    const vncDir = path.join(homeDir, '.vnc')
    commands.push(
      { label: 'Removing Obsidian config', cmd: 'rm', args: ['-rf', obsidianConfigDir] },
      { label: 'Removing VNC password', cmd: 'rm', args: ['-rf', vncDir] },
    )
  }

  commands.push(
    { label: 'Removing Obsidian package', cmd: 'sudo', args: ['dpkg', '-r', 'obsidian'] },
    // Clear failed/start-limit state so a later reinstall can start cleanly.
    { label: 'Clearing service state', cmd: 'systemctl', args: ['--user', 'reset-failed', 'xvfb.service', 'openbox.service', 'obsidian-headless.service', 'x11vnc.service', 'websockify.service'], optional: true },
    { label: 'Reloading systemd user daemon', cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
  )

  const stream = createSSEStream(commands, { name: 'Obsidian 移除' })
  const reader = stream.getReader()
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        // Remove unit files after all commands have run
        const unitFiles = ['xvfb.service', 'openbox.service', 'obsidian-headless.service', 'x11vnc.service', 'websockify.service']
        for (const file of unitFiles) {
          try { fs.unlinkSync(path.join(unitDir, file)) } catch {}
        }
        setObsidianConfig('installed', 'false')
        setObsidianConfig('couchdb_installed', 'false')
        if (deleteData) {
          setObsidianConfig('vnc_password', '')
          setObsidianConfig('couchdb_password', '')
        }
        controller.close()
        return
      }
      controller.enqueue(value)
    },
  })
}

export function uninstallCouchDB(deleteData = false): ReadableStream<Uint8Array> {
  const couchdbMethod = getObsidianConfig('couchdb_install_method')
  const dataDir = resolveHome(getObsidianConfig('couchdb_data_dir'))
  const etcDir = path.resolve(`${dataDir}/../couchdb-etc`)

  const commands: { label: string; cmd: string; args: string[] }[] = []

  if (couchdbMethod === 'docker') {
    commands.push(
      { label: 'Stopping CouchDB container', cmd: 'sudo', args: ['docker', 'stop', 'couchdb-for-ols'] },
      { label: 'Removing CouchDB container', cmd: 'sudo', args: ['docker', 'rm', 'couchdb-for-ols'] },
    )
    if (deleteData) {
      commands.push(
        { label: 'Removing CouchDB data files', cmd: 'sudo', args: ['rm', '-rf', dataDir, etcDir] },
      )
    }
  } else if (couchdbMethod === 'apt') {
    commands.push(
      { label: 'Stopping CouchDB service', cmd: 'sudo', args: ['systemctl', 'stop', 'couchdb'] },
      { label: 'Removing CouchDB package', cmd: 'sudo', args: ['apt', 'remove', '-y', 'couchdb'] },
    )
    if (deleteData) {
      commands.push(
        { label: 'Removing CouchDB data files', cmd: 'sudo', args: ['rm', '-rf', '/var/lib/couchdb'] },
      )
    }
  }

  const stream = createSSEStream(commands, { name: 'CouchDB 移除' })
  const reader = stream.getReader()
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        setObsidianConfig('couchdb_installed', 'false')
        controller.close()
        return
      }
      controller.enqueue(value)
    },
  })
}

/** Update LiveSync plugin data.json with current CouchDB credentials and E2EE settings if plugin exists */
function updateLiveSyncConfig(couchdbUrl: string, user: string, password: string, database: string): void {
  const vaultPath = resolveHome(getObsidianConfig('vault_path'))
  const dataPath = path.join(vaultPath, '.obsidian', 'plugins', 'obsidian-livesync', 'data.json')

  try {
    if (!fs.existsSync(dataPath)) return
    const existing = JSON.parse(fs.readFileSync(dataPath, 'utf8'))
    existing.couchDB_URI = couchdbUrl
    existing.couchDB_USER = user
    existing.couchDB_PASSWORD = password
    existing.couchDB_DBNAME = database

    // Sync E2EE settings from config
    const e2eeEnabled = getObsidianConfig('e2ee_enabled')
    const passphrase = getObsidianConfig('e2ee_passphrase')
    const pathObfuscation = getObsidianConfig('e2ee_path_obfuscation')
    if (e2eeEnabled) {
      existing.encrypt = e2eeEnabled === 'true'
      existing.passphrase = e2eeEnabled === 'true' ? passphrase : (existing.passphrase ?? '')
      existing.permitEmptyPassphrase = false
      existing.E2EEAlgorithm = existing.E2EEAlgorithm || 'v2'
    }
    if (pathObfuscation) {
      existing.usePathObfuscation = pathObfuscation === 'true'
    }

    fs.writeFileSync(dataPath, JSON.stringify(existing, null, 2))
  } catch {}
}

const COUCHDB_BIND_ADDRESS = '0.0.0.0'
const COUCHDB_CONTAINER = 'couchdb-for-ols'
let couchdbInstallRunning = false

function couchdbPasswordVerifier(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex')
  const iterations = 600_000
  const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256').toString('hex')
  return `-pbkdf2:sha256-${hash},${salt},${iterations}`
}

function couchdbPackageNeedsConfigure(): boolean {
  try {
    const status = execFileSync('dpkg-query', ['-W', '-f=${Status}', 'couchdb'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
    }).trim().split(/\s+/).at(-1)
    return status === 'half-configured' || status === 'unpacked'
  } catch {
    return false
  }
}

async function waitForCouchDB(
  method: 'apt' | 'docker', url: string, user: string, password: string,
  builtinAdminVerifier: string | undefined,
): Promise<void> {
  let reason = ''
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const response = await couchdbRequest(url, '/_up', user, password)
      await response.body?.cancel()
      reason = `/_up returned HTTP ${response.status}`
      if (response.status === 200) {
        if (isCouchDBServiceActive(method)) return
        reason = `${method === 'apt' ? 'couchdb.service' : COUCHDB_CONTAINER} is inactive`
      } else if (builtinAdminVerifier && user !== 'admin' && [401, 403].includes(response.status)) {
        // The Apache package only creates an account named "admin".
        const bootstrap = await couchdbRequest(url, '/_up', 'admin', password)
        await bootstrap.body?.cancel()
        if (bootstrap.status === 200 && isCouchDBServiceActive(method)) {
          const created = await couchdbRequest(url, `/_node/_local/_config/admins/${encodeURIComponent(user)}`, 'admin', password, {
            method: 'PUT', body: JSON.stringify(builtinAdminVerifier),
          })
          await created.body?.cancel()
          if (!created.ok) throw new Error(`Configuring the CouchDB administrator failed (HTTP ${created.status})`)
        }
      }
    } catch (err) {
      reason = err instanceof Error ? err.message : 'CouchDB request failed'
    }
    if (attempt < 29) await delay(2000)
  }
  throw new Error(`CouchDB readiness check timed out: ${reason}`)
}

/** Configure the CouchDB settings required by obsidian-livesync. */
async function configureCouchDB(
  url: string, user: string, password: string, database: string,
  enqueue: (event: InstallEvent) => void,
): Promise<void> {
  const setup = async (label: string, endpoint: string, method: string, value?: unknown) => {
    enqueue({ type: 'progress', data: label })
    let response: Response
    try {
      response = await couchdbRequest(url, endpoint, user, password, {
        method, body: value === undefined ? undefined : JSON.stringify(value),
      })
      await response.body?.cancel()
    } catch {
      throw new Error(`${label} failed: CouchDB did not respond`)
    }
    if (!response.ok && !(value === undefined && response.status === 412)) {
      throw new Error(`${label} failed: CouchDB returned HTTP ${response.status}`)
    }
  }

  // The package's postinst uses the verifier in its own curl calls. Ensure the
  // system databases exist with authenticated requests using the actual password.
  // Set n before creating the databases on Docker's default configuration.
  const nodeConfig = '/_node/_local/_config'
  await setup('Configuring single-node replication', `${nodeConfig}/cluster/n`, 'PUT', '1')
  for (const systemDb of ['_users', '_replicator']) {
    await setup(`Ensuring system database: ${systemDb}`, `/${systemDb}`, 'PUT')
  }
  const settings = [
    ['chttpd/require_valid_user', 'true'],
    ['chttpd_auth/require_valid_user', 'true'],
    ['httpd/WWW-Authenticate', 'Basic realm="couchdb"'],
    ['httpd/enable_cors', 'true'],
    ['chttpd/enable_cors', 'true'],
    ['chttpd/max_http_request_size', '4294967296'],
    ['couchdb/max_document_size', '50000000'],
    ['cors/credentials', 'true'],
    ['cors/origins', 'app://obsidian.md,capacitor://localhost,http://localhost'],
  ]
  for (const [setting, value] of settings) {
    await setup(`Setting CouchDB ${setting}`, `${nodeConfig}/${setting}`, 'PUT', value)
  }
  await setup(`Creating database: ${database}`, `/${database}`, 'PUT')
}

export function installCouchDB(method: 'docker' | 'apt'): ReadableStream<Uint8Array> {
  const user = getObsidianConfig('couchdb_user')
  const password = getObsidianConfig('couchdb_password') || generatePassword()
  const database = getObsidianConfig('couchdb_database')
  const couchdbUrl = getObsidianConfig('couchdb_url')
  const dataDir = resolveHome(getObsidianConfig('couchdb_data_dir'))
  const etcDir = path.resolve(dataDir, '../couchdb-etc')
  const commands: SSECommand[] = []
  let tempDir: string | undefined
  let ownsInstall = false
  let verifier: string | undefined
  let cookie: string | undefined
  const auth = Buffer.from(`${user}:${password}`).toString('base64')
  const adminAuth = Buffer.from(`admin:${password}`).toString('base64')

  return createSSEStream(commands, {
    name: `CouchDB 安裝（${method}）`,
    skipAptSelfHeal: true,
    redact(data) {
      for (const secret of [password, encodeURIComponent(password), auth, adminAuth, verifier, cookie]) {
        if (secret) data = data.replaceAll(secret, '[redacted]')
      }
      return data
    },
    onBefore() {
      if (couchdbInstallRunning) throw new Error('A CouchDB installation is already running')
      couchdbInstallRunning = ownsInstall = true
      setObsidianConfig('couchdb_installed', 'false')
      setObsidianConfig('couchdb_password', password)

      // LiveSync requires lowercase database names that do not start with "_".
      if (!/^[a-z][a-z0-9_]*$/.test(database)) {
        throw new Error('Invalid database name: start with a lowercase letter and use only lowercase letters, digits, and underscores')
      }
      if (!['http:', 'https:'].includes(new URL(couchdbUrl).protocol)) throw new Error('Invalid CouchDB URL')

      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-couchdb-'))
      if (method === 'docker') {
        if (/[\r\n]/.test(user + password)) throw new Error('CouchDB credentials must fit on a single line')
        fs.mkdirSync(dataDir, { recursive: true })
        fs.mkdirSync(etcDir, { recursive: true })
        const envFile = path.join(tempDir, 'docker.env')
        fs.writeFileSync(envFile, `COUCHDB_USER=${user}\nCOUCHDB_PASSWORD=${password}\n`, { mode: 0o600 })
        commands.push(
          { label: 'Adding user to docker group', cmd: 'sudo', args: ['usermod', '-aG', 'docker', os.userInfo().username] },
          { label: 'Removing existing container (if any)', cmd: 'sudo', args: ['docker', 'rm', '-f', COUCHDB_CONTAINER], optional: true },
          { label: 'Removing legacy couchdb container (if any)', cmd: 'sudo', args: ['docker', 'rm', '-f', 'couchdb'], optional: true },
          { label: 'Pulling CouchDB Docker image', cmd: 'sudo', args: ['docker', 'pull', 'couchdb:latest'] },
          { label: 'Starting CouchDB container', cmd: 'sudo', args: [
            'docker', 'run', '-d',
            '--name', COUCHDB_CONTAINER,
            '--env-file', envFile,
            '-v', `${dataDir}:/opt/couchdb/data`,
            '-v', `${etcDir}:/opt/couchdb/etc/local.d`,
            '-p', '5984:5984',
            '--restart', 'unless-stopped',
            'couchdb:latest',
          ] },
        )
      } else {
        const { suite, codename } = getCouchdbAptSuite()
        const source = path.join(tempDir, 'couchdb.list')
        const key = path.join(tempDir, 'couchdb-keys.asc')
        const keyring = path.join(tempDir, 'couchdb-archive-keyring.gpg')
        fs.writeFileSync(source, `deb [signed-by=/usr/share/keyrings/couchdb-archive-keyring.gpg] https://apache.jfrog.io/artifactory/couchdb-deb/ ${suite} main\n`)

        // Apache's postinst passes the debconf value to curl in argv. CouchDB
        // accepts a native salted verifier in its ini file, so seed that value
        // to keep the actual MCC-managed password out of process arguments.
        verifier = couchdbPasswordVerifier(password)
        cookie = crypto.randomBytes(32).toString('hex')
        const preseed = [
          'couchdb couchdb/mode select standalone',
          `couchdb couchdb/bindaddress string ${COUCHDB_BIND_ADDRESS}`,
          `couchdb couchdb/cookie string ${cookie}`,
          `couchdb couchdb/adminpass password ${verifier}`,
          `couchdb couchdb/adminpass_again password ${verifier}`,
          '',
        ].join('\n')
        const packageCommand = couchdbPackageNeedsConfigure()
          ? { label: 'Configuring the unpacked CouchDB package', cmd: 'sudo', args: ['-n', 'dpkg', '--configure', 'couchdb'] }
          : { label: 'Installing CouchDB', cmd: 'sudo', args: ['-n', 'apt-get', 'install', '-y', 'couchdb'] }
        commands.push(
          { label: 'Downloading CouchDB repository key', cmd: 'curl', args: ['-fsSL', '-o', key, 'https://couchdb.apache.org/repo/keys.asc'] },
          { label: 'Dearmoring GPG key', cmd: 'gpg', args: ['--batch', '--dearmor', '-o', keyring, key] },
          { label: 'Installing GPG key', cmd: 'sudo', args: ['-n', 'install', '-m', '0644', keyring, '/usr/share/keyrings/couchdb-archive-keyring.gpg'] },
          { label: `Adding CouchDB apt repository (${suite}${suite === codename ? '' : `, fallback for ${codename || 'missing OS codename'}`})`, cmd: 'sudo', args: ['-n', 'install', '-m', '0644', source, '/etc/apt/sources.list.d/couchdb.list'] },
          { label: 'Updating apt repositories', cmd: 'sudo', args: ['-n', 'apt-get', 'update'] },
          { label: 'Preseeding standalone CouchDB', cmd: 'sudo', args: ['-n', 'debconf-set-selections'], input: preseed },
          packageCommand,
          { label: 'Starting CouchDB service', cmd: 'sudo', args: ['-n', 'systemctl', 'start', 'couchdb.service'] },
        )
      }
    },
    async onAfter(enqueue) {
      enqueue({ type: 'progress', data: 'Waiting for CouchDB to be ready...' })
      await waitForCouchDB(method, couchdbUrl, user, password, verifier)
      await configureCouchDB(couchdbUrl, user, password, database, enqueue)
      await waitForCouchDB(method, couchdbUrl, user, password, verifier)
      updateLiveSyncConfig(couchdbUrl, user, password, database)
      setObsidianConfig('couchdb_install_method', method)
      setObsidianConfig('couchdb_installed', 'true')
      enqueue({ type: 'log', data: 'CouchDB is ready' })
    },
    onFinally() {
      try {
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
      } finally {
        if (ownsInstall) couchdbInstallRunning = false
      }
    },
  })
}
