import { expect, type Locator } from '@playwright/test'

export async function waitForInstallOutcome(success: Locator, error: Locator, timeout: number) {
  const visibleError = error.filter({ visible: true }).first()
  await expect(success.filter({ visible: true }).or(visibleError).first()).toBeVisible({ timeout })
  if (await visibleError.isVisible()) {
    throw new Error(`Installer failed: ${(await visibleError.innerText()).trim()}`)
  }
}
