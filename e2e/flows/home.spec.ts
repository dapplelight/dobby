import { expect, test } from "@playwright/test"

// Flow 1: sign in with the link, see what needs you on the home page.
test("home lists the tickets that need you", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  const base = process.env.DOBBY_APP_URL!
  await page.goto(`${base}/auth?token=flows-token`)
  await page.goto(`${base}/`)
  await page.getByRole("listbox", { name: "Needs you" }).waitFor()
  await expect(page.getByRole("option", { name: /CSV export/ })).toBeVisible()
  await expect(page.getByRole("option", { name: /Login loop on Safari/ })).toBeVisible()
  expect(errors).toEqual([])
})
