import { expect, type Page } from '@playwright/test'
import { ackLeftoverDeploys } from '../../../scripts/e2e/twnoc/lib/whmcs-deploy-list.mjs'

export async function openDeployForm(page: Page, app: 'openclaw' | 'hermes' = 'openclaw') {
  const { WHMCS_LOGIN_URL, WHMCS_USER, WHMCS_PASSWORD, WHMCS_HERMES_SERVICE_ID, E2E_REBUILD_PASSWORD } = process.env

  page.on('dialog', dialog => { dialog.accept().catch(() => {}) })
  await page.goto(WHMCS_LOGIN_URL!)
  await page.getByRole('textbox', { name: /Email/i }).fill(WHMCS_USER!)
  await page.getByRole('textbox', { name: /密碼|Password/i }).fill(WHMCS_PASSWORD!)
  await page.getByRole('button', { name: /登入|Log\s*In/i }).click()
  await page.waitForLoadState('networkidle')

  if (app === 'hermes' && WHMCS_HERMES_SERVICE_ID) {
    if (!/^\d+$/.test(WHMCS_HERMES_SERVICE_ID)) throw new Error('Set WHMCS_HERMES_SERVICE_ID to a numeric service ID')
    await page.goto(new URL(`clientarea.php?action=productdetails&id=${WHMCS_HERMES_SERVICE_ID}`, WHMCS_LOGIN_URL).href)
  } else {
    await page.getByRole('button', { name: /檢視詳情/ }).first().click()
  }
  if (app === 'hermes') {
    const host = process.env.E2E_SSH_HOST
    if (!host) throw new Error('Set E2E_SSH_HOST to the WHMCS throwaway')
    await expect(page.getByText(host, { exact: false }).first()).toBeVisible()
  }
  const deployList = page.locator('a[href*="openclaw-deployer/deploy-list.php"]')
  const legacyLabel = page.getByRole('link', { name: /OpenClaw 部署/ })
  await deployList.or(legacyLabel).first().click()
  const deployListUrl = page.url()
  await ackLeftoverDeploys(page)
  const priorHermesDeployIds = app === 'hermes'
    ? await page.locator('tr[data-href*="deploy-info.php"]').filter({ hasText: /hermes/i }).evaluateAll(rows =>
        rows.flatMap(row => {
          const id = new URL(row.getAttribute('data-href')!, location.href).searchParams.get('id')
          return id ? [id] : []
        }))
    : []
  await page.getByRole('button', { name: /新增部署/ }).click()

  if (app === 'hermes') await page.locator('input[type="radio"][value="hermes"]').check()
  if (E2E_REBUILD_PASSWORD) {
    await page.getByRole('radio', { name: /已變更/ }).check()
    await page.getByRole('textbox', { name: /SSH 密碼/ }).fill(E2E_REBUILD_PASSWORD)
  }
  return { deployListUrl, priorHermesDeployIds }
}
