import { expect, test } from "@playwright/test"

// Flow 3: a blocked ticket shows its question above the answer box, without the internal BLOCKED prefix.
test("answer dialog shows the question", async ({ page }) => {
  const base = process.env.DOBBY_APP_URL!
  await page.goto(`${base}/auth?token=flows-token`)
  await page.goto(`${base}/`)
  await page.getByRole("option", { name: /Login loop on Safari/ }).click()
  await page.getByRole("button", { name: /^Answer/ }).click()
  await page.getByRole("dialog").getByText("keep the old cookie?").waitFor()
  await expect(page.locator("[data-question]")).not.toContainText("BLOCKED")
})
