import type { Locator } from '@playwright/test'
import { expect, it, vi } from 'vitest'
import { waitForInstallOutcome } from '../e2e/utils/install-outcome'

vi.mock('@playwright/test', () => ({
  expect: (locator: Locator) => ({
    toBeVisible: async () => {
      if (!(await locator.isVisible())) throw new Error('No visible outcome')
    },
  }),
}))

interface Match {
  text: string
  id?: string
  hidden?: boolean
}

function mockLocator(matches: Match[]): Locator {
  return {
    matches,
    page: () => ({
      locator: (selector: string) => {
        expect(selector).toBe(':not(#__next-route-announcer__)')
        return mockLocator(matches.filter(match => match.id !== '__next-route-announcer__'))
      },
    }),
    and: (other: { matches: Match[] }) => mockLocator(matches.filter(match => other.matches.includes(match))),
    filter: ({ visible, hasText }: { visible: boolean; hasText?: RegExp }) =>
      mockLocator(matches.filter(match => visible === !match.hidden && (!hasText || hasText.test(match.text)))),
    or: (other: { matches: Match[] }) => mockLocator([...matches, ...other.matches]),
    first: () => mockLocator(matches.slice(0, 1)),
    isVisible: async () => matches.some(match => !match.hidden),
    innerText: async () => matches[0].text,
  } as unknown as Locator
}

const unrelatedAlerts = [
  { id: '__next-route-announcer__', text: 'Setup' },
  { text: '' },
  { text: ' \n ' },
  { text: 'Hidden error', hidden: true },
]

it('keeps waiting when only unrelated alerts are present', async () => {
  await expect(waitForInstallOutcome(mockLocator([]), mockLocator(unrelatedAlerts), 10))
    .rejects.toThrow('No visible outcome')
})

it('accepts success in the presence of unrelated alerts', async () => {
  const success = mockLocator([{ text: 'Installed' }])
  await expect(waitForInstallOutcome(success, mockLocator(unrelatedAlerts), 10)).resolves.toBeUndefined()
})

it('fails on a visible installer error even when success is visible', async () => {
  const success = mockLocator([{ text: 'Installed' }])
  const error = mockLocator([...unrelatedAlerts, { text: '  Package installation failed  ' }])
  await expect(waitForInstallOutcome(success, error, 10)).rejects.toThrow('Installer failed: Package installation failed')
})
