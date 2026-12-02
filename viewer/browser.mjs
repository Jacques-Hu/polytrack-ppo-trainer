import { chromium } from "playwright";

export function launchBrowser({ headless = true, render = false } = {}) {
  return chromium.launch({
    headless,
    timeout: 30_000,
    executablePath: process.env.PPO_CHROMIUM_PATH,
    args: render && headless ? ["--enable-unsafe-swiftshader"] : [],
  });
}
