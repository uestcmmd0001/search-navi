import { Page } from "playwright";
import { SystemRecord } from "../types/domain.js";

export class LoginHandler {
  async loginIfNeeded(page: Page, system: SystemRecord) {
    if (system.loginType === "none") {
      return;
    }

    if (system.loginType !== "password") {
      throw new Error(`Login type ${system.loginType} is not implemented yet.`);
    }

    const username = system.usernameEnv ? process.env[system.usernameEnv] : undefined;
    const password = system.passwordEnv ? process.env[system.passwordEnv] : undefined;
    if (!username || !password) {
      throw new Error("Missing username/password env values for password login.");
    }

    await page.waitForLoadState("domcontentloaded", { timeout: 30000 }).catch(() => undefined);

    const usernameInput = page
      .locator(
        [
          "input:visible[name='loginName']",
          "input:visible[name*='user' i]",
          "input:visible[id*='user' i]",
          "input:visible[name*='login' i]",
          "input:visible[id*='login' i]",
          "input:visible[placeholder*='账号']",
          "input:visible[placeholder*='用户名']",
          "input:visible[type='text']"
        ].join(", ")
      )
      .first();
    const passwordInput = page.locator("input:visible[type='password']").first();
    const loginButton = page
      .locator(
        "button:visible[type='submit'], input:visible[type='submit'], button:visible:has-text('登录'), button:visible:has-text('登陆')"
      )
      .first();

    await usernameInput.fill(username, { timeout: 10000 });
    await passwordInput.fill(password, { timeout: 10000 });
    await Promise.all([
      page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => undefined),
      loginButton.click({ timeout: 10000 })
    ]);
  }
}
