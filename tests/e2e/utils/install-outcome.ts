import { expect, type Locator } from '@playwright/test'

export async function waitForInstallOutcome(success: Locator, error: Locator, timeout: number) {
  // Next.js's route announcer is visible to Playwright and can contain a page title.
  const visibleError = error
    .and(error.page().locator(':not(#__next-route-announcer__)'))
    .filter({ visible: true, hasText: /\S/ })
    .first()
  await expect(success.filter({ visible: true }).or(visibleError).first()).toBeVisible({ timeout })
  if (await visibleError.isVisible()) {
    throw new Error(`Installer failed: ${(await visibleError.innerText()).trim()}`)
  }
}
