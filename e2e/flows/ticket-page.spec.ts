import { expect, test } from "@playwright/test"

// Flow 4: /ticket/<id> opens the ticket's own page; a signed-out visitor sees one signed-out banner and cannot start a ticket.
test("ticket link opens the ticket page", async ({ page }) => {
  const base = process.env.DOBBY_APP_URL!
  await page.goto(`${base}/auth?token=flows-token`)
  await page.goto(`${base}/ticket/205`)
  await page.waitForURL(/\/pr\/205$/)
  await page.getByRole("heading", { level: 1 }).waitFor()
  await expect(page.locator("body")).not.toContainText(/Not Found/i)
})

test("signed out shows one banner and disables New ticket", async ({ page }) => {
  await page.goto(`${process.env.DOBBY_APP_URL!}/`)
  await page.locator('[data-state="expired"]').waitFor()
  await expect(page.getByRole("button", { name: "New ticket" })).toBeDisabled()
})
