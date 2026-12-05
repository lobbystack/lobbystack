import { expect, test } from "@playwright/test";

test("login and signup pages expose accessible auth forms", async ({ page }) => {
  await page.goto("/en/login");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByLabel("LobbyStack")).toBeVisible();
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page.getByLabel("Password")).toBeVisible();
  await expect(page.getByRole("link", { name: "Create one" })).toHaveAttribute("href", "/en/signup");
  // "Sign in" alone would also match the passkey button, "Sign in with a passkey".
  // A pill: the radius covers at least half the height, whatever size the button is.
  const signIn = page.getByRole("button", { name: "Sign in", exact: true });
  const shape = await signIn.evaluate((button) => ({ radius: Number.parseFloat(getComputedStyle(button).borderTopLeftRadius), height: button.getBoundingClientRect().height }));
  expect(shape.radius).toBeGreaterThanOrEqual(shape.height / 2);
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();

  await page.goto("/en/signup");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page.getByLabel("Password")).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/en/login");
});

test("sign-in errors say whether Google's sign-in expired or something else failed", async ({ page }) => {
  // The e2e server has no Google OAuth client, so the browser is told Google is offered.
  await page.route("**/api/auth/providers", route => route.fulfill({ json: { google: true, passkey: false } }));
  await page.goto("/login?error=state_mismatch");
  await expect(page).toHaveURL(/\/[a-z]{2}\/login\?error=state_mismatch$/);
  await page.goto("/en/login?error=state_mismatch");
  await expect(page.getByText("Your Google sign-in expired. Try again.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeEnabled();

  await page.goto("/fr/signup?google=error&error=state_mismatch");
  await expect(page.getByText("Votre connexion Google a expiré. Réessayez.")).toBeVisible();

  // An MCP client the server doesn't know lands on the sign-in page too.
  await page.goto("/en/login?error=invalid_client&error_description=client+not+found");
  await expect(page.getByText("We couldn't sign you in. Try again.")).toBeVisible();
  await expect(page.getByText("We couldn't sign you in with Google. Try again.")).toHaveCount(0);
});

test("legacy auth URLs redirect permanently to the canonical locale", async ({ page }) => {
  const response = await page.request.get("/login?lng=fr&campaign=fall", { maxRedirects: 0 });
  expect(response.status()).toBe(308);
  expect(response.headers().location).toBe("/fr/login?campaign=fall");
  expect(response.headers()["set-cookie"]).toContain("lobbystack.locale=fr");

  await page.goto("/signup");
  await expect(page).toHaveURL(/\/fr\/signup$/);
  await expect(page.getByRole("heading", { name: "Créer votre compte" })).toBeVisible();
});

test("an explicit query locale replaces a stale browser choice after redirect", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lobbystack.locale", "en"));
  await page.goto("/login?lng=fr");

  await expect(page).toHaveURL(/\/fr\/login$/);
  await expect(page.getByRole("heading", { name: "Bon retour" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lobbystack.locale"))).toBe("fr");
});

test("auth layout preserves the original mobile composition", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/en/login");

  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  const submitBox = await page.getByRole("button", { name: "Sign in", exact: true }).boundingBox();
  expect(submitBox?.width ?? 0).toBeGreaterThan(300);
  await expect(page.getByRole("contentinfo")).toContainText("Terms");
  await expect(page.getByRole("contentinfo")).toContainText("Privacy");
});

test("verification callbacks remain local even with malformed return URLs", async ({ page }) => {
  const appOrigin = new URL(test.info().project.use.baseURL as string).origin;
  const navigationOrigins: string[] = [];
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      navigationOrigins.push(new URL(request.url()).origin);
    }
  });

  for (const callback of ["https://example.invalid/elsewhere", "//example.invalid/elsewhere", "/\\example.invalid/elsewhere"]) {
    const verification = page.waitForRequest(request => new URL(request.url()).pathname === "/api/auth/verify-email");
    await page.goto(`/en/verify-email?token=fixture-token&callbackURL=${encodeURIComponent(callback)}`, { waitUntil: "commit" });
    const destination = new URL((await verification).url());
    expect(destination.origin).toBe(appOrigin);
    expect(destination.pathname).toBe("/api/auth/verify-email");
    expect(destination.searchParams.get("token")).toBe("fixture-token");
    expect(destination.searchParams.get("callbackURL")).toBe("/en/login?verified=true");
    await page.waitForURL(url => url.origin === appOrigin && url.pathname === "/en/login");
    expect(new URL(page.url()).origin).toBe(appOrigin);
    expect(navigationOrigins.every(origin => origin === appOrigin)).toBe(true);
  }
});
