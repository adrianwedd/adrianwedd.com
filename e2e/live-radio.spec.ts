import { test, expect } from '@playwright/test';
import { clickHeaderLink, expectNoVtReload } from './fixtures';

test('@smoke leaving the page releases the live radio stream', async ({ page }) => {
  // Hold the playlist request open, so the player stays in one known state
  // (connecting, with its source attached) without touching the real station.
  await page.route('https://undertow.wtf/**', () => {});
  await page.goto('/projects/undertow/');

  const radio = page.locator('[data-live-radio]').last();
  // The button is server-rendered: press until the island has hydrated.
  await expect(async () => {
    await radio.getByRole('button', { name: /^Play/ }).click({ timeout: 1000 });
    await expect(radio).toHaveAttribute('data-state', 'connecting', { timeout: 500 });
  }).toPass();

  const audio = await radio.locator('audio').elementHandle();
  expect(await audio!.getAttribute('src')).toBeTruthy();

  await expectNoVtReload(page, async () => {
    await clickHeaderLink(page, 'Blog');
    await page.waitForURL('**/blog/');
  });

  // The page swap detaches the element; the player itself must let go of the
  // stream, or a detached element keeps loading it.
  await expect.poll(() => audio!.evaluate((el) => el.isConnected)).toBe(false);
  await expect.poll(() => audio!.evaluate((el) => el.getAttribute('src'))).toBeNull();
});
