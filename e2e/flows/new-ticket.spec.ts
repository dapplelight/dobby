import { expect, test } from "@playwright/test"

// Flow 2: N opens the New ticket dialog, typing goes into the field, and the button says what is missing.
test("new ticket dialog takes typing and explains the empty field", async ({ page }) => {
  const base = process.env.DOBBY_APP_URL!
  await page.goto(`${base}/auth?token=flows-token`)
  await page.goto(`${base}/`)
  await page.getByRole("listbox", { name: "Needs you" }).waitFor()
  await page.keyboard.press("n")
  await page.getByRole("dialog").waitFor()
  await page.keyboard.type("gr") // "g" then "r" is the Reviews shortcut: here it must land in the field
  await expect(page.getByLabel("What to build")).toHaveValue("gr")
  await page.getByLabel("What to build").fill("")
  await expect(page.getByText("Needs what to build.")).toBeVisible()
  await expect(page.getByRole("button", { name: "Add ticket" })).toBeDisabled()
})
