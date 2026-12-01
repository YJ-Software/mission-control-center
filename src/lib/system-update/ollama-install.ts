import { runNonInteractive } from './dpkg-repair'
import { withAptTimeoutConfig, withPackageLock } from './package-lock'

// Keep the upstream script running as the MCC user. Its CUDA branch uses
// both sudo and sudo -E, so forward APT_CONFIG explicitly for package tools.
const INSTALL_SCRIPT = [
  'set -o pipefail',
  'export APT_CONFIG="$1"',
  'sudo() {',
  '  local sudo_args=()',
  '  if [[ $1 == -E ]]; then sudo_args=(-E); shift; fi',
  '  case "$1" in',
  '    apt-get|dpkg) command sudo "${sudo_args[@]}" -n env "APT_CONFIG=$APT_CONFIG" LC_ALL=C "$@" ;;',
  '    *) command sudo "${sudo_args[@]}" "$@" ;;',
  '  esac',
  '}',
  'export -f sudo',
  'curl -fsSL https://ollama.com/install.sh | bash',
].join('\n')

export async function installOllamaVendor(timeoutMs: number, report: (message: string) => void): Promise<void> {
  const result = await withPackageLock(seconds => withAptTimeoutConfig(seconds, config =>
    runNonInteractive('bash', ['-c', INSTALL_SCRIPT, 'mcc-ollama-install', config], timeoutMs),
  ), report, false)
  if (result.code !== 0) {
    const detail = result.stderr.trim().slice(-2000) || result.stdout.trim().slice(-2000)
    throw new Error(detail || `Ollama installer exited with code ${result.code}`)
  }
}
