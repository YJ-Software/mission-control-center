/** OS package updates for Debian/Ubuntu hosts.
 *
 * Detection uses update-notifier's `apt-check`, which needs no root and prints
 * `<updates>;<security>` — on **stderr**, with stdout empty. Reading stdout
 * quietly reports "no updates" on a box with dozens pending, so the reader has
 * to take stderr. Verified on the throwaway (Ubuntu 24.04): "51;0". */

export interface AptCounts {
  updates: number
  security: number
}

/** Parse apt-check output. Returns null when the tool could not be read at all
 * — "we don't know" and "nothing to update" must not look the same. */
export function parseAptCheck(raw: string): AptCounts | null {
  const m = raw.trim().match(/^(\d+);(\d+)$/)
  if (!m) return null
  return { updates: Number(m[1]), security: Number(m[2]) }
}

/** /var/run/reboot-required.pkgs — one package name per line. */
export function parseRebootPackages(raw: string): string[] {
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

import type { PhaseSpec } from '@/lib/jobs/runner'
import { DPKG_REPAIR_ARGS, DPKG_REPAIR_LABEL, runNonInteractive, sudoNonInteractiveArgs } from './dpkg-repair'
import { skipBusyDpkgRepair, withPackageLock } from './package-lock'

function packagePhase(name: string, args: readonly string[], autoRepair = false): PhaseSpec {
  return {
    name,
    async inline(log, { setPid }) {
      const report = (message: string) => log('system', message)
      const run = (seconds?: number) =>
        runNonInteractive('sudo', sudoNonInteractiveArgs(args, seconds), undefined, log, setPid)

      if (!autoRepair) return (await withPackageLock(run, report)).code
      if (skipBusyDpkgRepair(report)) return 0
      const result = await run()
      if (result.code !== 0) {
        log('stderr', `[dpkg-repair] dpkg --configure -a 失敗（exit ${result.code}），繼續執行後續步驟`)
      }
      return 0
    },
  }
}

export function buildDpkgRepairPhase(): PhaseSpec {
  return packagePhase('dpkg --configure -a', DPKG_REPAIR_ARGS)
}

/** Refresh package lists before upgrade, which preserves installed packages. */
export function buildSystemUpdatePhases(): PhaseSpec[] {
  return [
    packagePhase(DPKG_REPAIR_LABEL, DPKG_REPAIR_ARGS, true),
    packagePhase('apt-get update', ['apt-get', 'update']),
    packagePhase('apt-get upgrade', ['apt-get', 'upgrade']),
  ]
}

/** Reboot after a short delay so the HTTP response gets out first. Running
 * `systemctl reboot` inline kills the server mid-reply and the dashboard shows a
 * network error instead of a confirmation.
 *
 * Not backgrounded with `&`: the caller runs it through an async exec and needs
 * the exit status. On success the host goes down and the callback never runs;
 * if sudo refuses (`-n`: no password prompt to hang on) or systemctl fails, the
 * caller must clear the "restart pending" flag at once instead of blocking new
 * installs for the whole ttl. */
export function buildRebootCommand(): string {
  return 'sh -c "sleep 3; sudo -n systemctl reboot"'
}
