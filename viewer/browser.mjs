import { chromium } from "playwright";

export function launchBrowser({ headless = true, render = false } = {}) {
  // Rendering checks use software graphics on Linux virtual displays.
  // Validation workers only run the game physics and do not need WebGL.
  const softwareGraphics = render && (headless || process.platform === "linux");
  const args = softwareGraphics ? ["--enable-unsafe-swiftshader"] : [];
  if (render && !headless && process.platform === "linux")
    args.push("--use-gl=angle", "--use-angle=swiftshader");
  return chromium.launch({
    headless,
    timeout: 30_000,
    executablePath: process.env.PPO_CHROMIUM_PATH,
    args,
  });
}
