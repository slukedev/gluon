import { admin, expect, open, test } from "./fixtures";

const SWITCHES = ["Update apps automatically", "Update the system automatically", "Restart when needed"];

test("automatic updates of apps, the system and restarts start off, and a switch says when it changed", async ({ page }, testInfo) => {
  await open(page, "/settings/updates");
  const panel = page.getByRole("main");
  for (const name of SWITCHES) await expect(panel.getByRole("switch", { name })).toBeVisible();
  // One setting for the whole server: the phone run only checks the switches are there to reach.
  if (testInfo.project.name === "phone") return;

  for (const name of SWITCHES) await expect(panel.getByRole("switch", { name })).not.toBeChecked();
  // Saving any of these asks for the password again unless it was given recently.
  expect((await page.request.post("/api/auth/reauth", { data: { password: admin.password } })).ok()).toBe(true);

  const apps = panel.getByRole("switch", { name: "Update apps automatically" });
  await apps.click();
  await expect(apps).toBeChecked();
  await expect(page.getByText("Apps update automatically", { exact: true })).toBeVisible();
  await expect(panel.getByText("An app that doesn't start goes back.", { exact: false })).toBeVisible();
  // The hour they run in appears with the first switch that needs it.
  await expect(panel.getByRole("combobox", { name: "Hour for automatic updates" })).toBeVisible();

  await page.reload();
  await expect(panel.getByRole("switch", { name: "Update apps automatically" })).toBeChecked();
  await panel.getByRole("switch", { name: "Update apps automatically" }).click();
  await expect(page.getByText("Apps no longer update automatically", { exact: true })).toBeVisible();
  await expect(panel.getByRole("switch", { name: "Update apps automatically" })).not.toBeChecked();

  const system = panel.getByRole("switch", { name: "Update the system automatically" });
  if (await system.isDisabled()) {
    // No apt on the test machine: the reason is right there instead.
    await expect(panel.getByText("Needs apt, the installer Debian and Ubuntu use.")).toBeVisible();
  }
});
