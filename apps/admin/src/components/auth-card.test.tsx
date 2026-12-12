// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { i18n as I18nextInstance } from "i18next";
import type { PartnerBranding } from "@/lib/branding-snapshot";
import { AuthCard } from "./auth-card";
import { BrandingProvider } from "./branding-provider";
const analytics = vi.hoisted(() => ({ record: vi.fn() }));
const navigation = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => navigation }));
const passkeyClient = vi.hoisted(() => ({ signIn: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({ authClient: { signIn: { passkey: passkeyClient.signIn } } }));
vi.mock("@/lib/auth-success-analytics", () => ({ recordAuthSuccess: analytics.record }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en", resolvedLanguage: "en" } }) }));
vi.mock("@/components/turnstile", () => ({ Turnstile: ({ siteKey, onTokenChange }: { siteKey: string; onTokenChange: (token: string) => void }) => <button data-testid="challenge" data-site-key={siteKey} onClick={() => onTokenChange("fixture-challenge-token")}>Solve challenge</button> }));
vi.mock("@/lib/affiliate-referral", () => ({ captureAffiliateReferralFromUrl: () => null, getAffiliateVisitorId: () => "fixture" }));
beforeEach(() => { vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", ""); window.history.replaceState(null, "", "/"); Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null }); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} }); vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: "INVALID_CREDENTIALS" }, { status: 401 }))); });
afterEach(async () => { cleanup(); sessionStorage.clear(); await new Promise(resolve => setTimeout(resolve, 60)); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
describe("White Label sign-in and sign-up", () => {
  it("links between White Label's own pages and shows no business onboarding steps", () => {
    window.history.replaceState(null, "", "/partner/signup?invitation=token");
    render(<AuthCard mode="signup" partner={{ returnTo: "/partner/signup?invitation=token" }} />);
    expect(screen.getByText("partner.eyebrow")).toBeTruthy();
    expect(screen.getByRole("link", { name: "signup.signIn" }).getAttribute("href")).toBe("/partner/login?returnTo=%2Fpartner%2Fsignup%3Finvitation%3Dtoken");
  });
  it("opens the partner console after signing in", async () => {
    window.history.replaceState(null, "", "/partner/login");
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, search: "", origin: window.location.origin });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: "session", user: { id: "partner" } }));
    render(<AuthCard mode="login" partner={{ returnTo: "/partner" }} />);
    await userEvent.type(screen.getByLabelText("login.email"), "owner@example.invalid");
    await userEvent.type(screen.getByLabelText("login.password"), "Valid-Password-123!");
    await userEvent.click(screen.getByRole("button", { name: "login.submit" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/partner"));
  });
  it("sends a forgotten password back to the partner console", () => {
    window.history.replaceState(null, "", "/partner/login?returnTo=%2Fpartner%2Fid%2Fteam");
    render(<AuthCard mode="login" partner={{ returnTo: "/partner" }} />);
    expect(screen.getByRole("link", { name: "login.forgotPassword" }).getAttribute("href")).toBe("/en/forgot-password?returnTo=%2Fpartner%2Fid%2Fteam");
  });
});
describe("original login and signup behavior", () => {
  it("preserves calculator attribution and a safe return path when switching to login", () => {
    window.history.replaceState(null, "", "/en/signup?source=calculator&returnTo=%2Fagent");
    render(<AuthCard mode="signup" />);
    expect(screen.getByRole("link", { name: "signup.signIn" }).getAttribute("href")).toBe("/en/login?returnTo=%2Fagent&source=calculator");
  });
  it("carries the calculator source into the deferred signup analytics event", async () => {
    window.history.replaceState(null, "", "/en/signup?source=calculator");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: "session", user: { id: "operator" } }));
    render(<AuthCard mode="signup" />);
    await userEvent.type(screen.getByLabelText("signup.email"), "owner@example.invalid");
    await userEvent.type(screen.getByLabelText("signup.password"), "Valid-Password-123!");
    await userEvent.click(screen.getByRole("button", { name: "signup.submit" }));
    await waitFor(() => expect(analytics.record).toHaveBeenCalledWith("web.auth.signup_succeeded", { method: "email", source: "calculator" }));
  });
  it("shows verification code entry when signup succeeds without a session", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: null, user: { id: "operator" } }));
    render(<AuthCard mode="signup" />);
    await userEvent.type(screen.getByLabelText("signup.email"), "owner@example.invalid");
    await userEvent.type(screen.getByLabelText("signup.password"), "Valid-Password-123!");
    await userEvent.click(screen.getByRole("button", { name: "signup.submit" }));
    expect(await screen.findByLabelText("verifyEmail.codeLabel")).toBeTruthy();
    expect(document.querySelectorAll('[data-slot="input-otp-slot"]')).toHaveLength(6);
    expect(screen.getByRole("button", { name: "verifyEmail.verify" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "signup.submit" })).toBeNull();
    expect(analytics.record).not.toHaveBeenCalled();
  });
  it("says the address is invalid when the server refuses it", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ code: "INVALID_EMAIL" }, { status: 400 }));
    render(<AuthCard mode="signup" />);
    await userEvent.type(screen.getByLabelText("signup.email"), "owner@example.com");
    await userEvent.type(screen.getByLabelText("signup.password"), "Valid-Password-123!");
    await userEvent.click(screen.getByRole("button", { name: "signup.submit" }));
    expect(await screen.findByText("signup.emailInvalid")).toBeTruthy();
  });
  it("shows verification entry after the password-authenticated login sends a code", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ code: "EMAIL_NOT_VERIFIED" }, { status: 403 }));
    render(<AuthCard mode="login" />);
    await userEvent.type(screen.getByLabelText("login.email"), "owner@example.invalid");
    await userEvent.type(screen.getByLabelText("login.password"), "Valid-Password-123!");
    await userEvent.click(screen.getByRole("button", { name: "login.submit" }));
    expect(await screen.findByLabelText("verifyEmail.codeLabel")).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("verifies the six-digit code and records authentication success", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ token: null, user: { id: "operator" } }))
      .mockResolvedValueOnce(Response.json({ status: true, token: null }))
      .mockResolvedValueOnce(Response.json({ token: "session", user: { id: "operator" } }));
    render(<AuthCard mode="signup" />);
    await userEvent.type(screen.getByLabelText("signup.email"), "Owner@Example.invalid");
    await userEvent.type(screen.getByLabelText("signup.password"), "Valid-Password-123!");
    await userEvent.click(screen.getByRole("button", { name: "signup.submit" }));
    await userEvent.type(await screen.findByLabelText("verifyEmail.codeLabel"), "12ab3456");
    await userEvent.click(screen.getByRole("button", { name: "verifyEmail.verify" }));
    await waitFor(() => expect(fetch).toHaveBeenNthCalledWith(2, "/api/auth/email-otp/verify-email", expect.objectContaining({ body: JSON.stringify({ email: "owner@example.invalid", otp: "123456" }) })));
    expect(fetch).toHaveBeenNthCalledWith(3, "/api/auth/sign-in/email", expect.objectContaining({ body: JSON.stringify({ email: "owner@example.invalid", password: "Valid-Password-123!" }) }));
    expect(analytics.record).toHaveBeenCalledExactlyOnceWith("web.auth.signup_succeeded", { method: "email" });
    expect(screen.getByLabelText("verifyEmail.codeLabel")).toBeTruthy();
    expect((screen.getByRole("button", { name: "verifyEmail.verifying" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("verifyEmail.verifiedTitle")).toBeNull();
  });
  it.each(["http", "network"])("returns to login when sign-in fails after verification (%s)", async failure => {
    window.history.replaceState(null, "", "/en/signup?returnTo=%2Fagent");
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ token: null, user: { id: "operator" } }))
      .mockResolvedValueOnce(Response.json({ status: true, token: null }));
    if (failure === "http") vi.mocked(fetch).mockResolvedValueOnce(Response.json({ code: "INVALID_CREDENTIALS" }, { status: 401 }));
    else vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    render(<AuthCard mode="signup" />);
    await userEvent.type(screen.getByLabelText("signup.email"), "owner@example.invalid");
    await userEvent.type(screen.getByLabelText("signup.password"), "Valid-Password-123!");
    await userEvent.click(screen.getByRole("button", { name: "signup.submit" }));
    await userEvent.type(await screen.findByLabelText("verifyEmail.codeLabel"), "123456");
    await userEvent.click(screen.getByRole("button", { name: "verifyEmail.verify" }));
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledWith("/en/login?returnTo=%2Fagent"));
    expect(JSON.parse(sessionStorage.getItem("auth-verification-recovery")!).email).toBe("owner@example.invalid");
    cleanup();
    render(<AuthCard mode="login" />);
    expect(await screen.findByText("errors.verificationSignInFailed")).toBeTruthy();
    expect((screen.getByLabelText("login.email") as HTMLInputElement).value).toBe("owner@example.invalid");
    expect(sessionStorage.getItem("auth-verification-recovery")).toBeNull();
    expect(analytics.record).not.toHaveBeenCalled();
  });
  it("resends a verification code from the code entry screen", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ token: null, user: { id: "operator" } }))
      .mockResolvedValueOnce(Response.json({ success: true }));
    render(<AuthCard mode="signup" />);
    await userEvent.type(screen.getByLabelText("signup.email"), "owner@example.invalid");
    await userEvent.type(screen.getByLabelText("signup.password"), "Valid-Password-123!");
    await userEvent.click(screen.getByRole("button", { name: "signup.submit" }));
    const code = await screen.findByLabelText("verifyEmail.codeLabel") as HTMLInputElement;
    await userEvent.type(code, "123456");
    await userEvent.click(await screen.findByRole("button", { name: "verifyEmail.resend" }));
    expect(await screen.findByText("verifyEmail.codeSent")).toBeTruthy();
    expect(code.value).toBe("");
    expect(document.activeElement).toBe(code);
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/auth/email-otp/send-verification-otp", expect.objectContaining({ body: JSON.stringify({ email: "owner@example.invalid", type: "email-verification" }) }));
  });
  it("only requests another challenge when the server rejects the flow proof", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "fixture-site-key");
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ token: null, user: { id: "operator" } }))
      .mockResolvedValueOnce(Response.json({ code: "CHALLENGE_FAILED" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ success: true }));
    render(<AuthCard mode="signup" />);
    await userEvent.type(screen.getByLabelText("signup.email"), "owner@example.invalid");
    await userEvent.type(screen.getByLabelText("signup.password"), "Valid-Password-123!");
    await userEvent.click(screen.getByRole("button", { name: "Solve challenge" }));
    await userEvent.click(screen.getByRole("button", { name: "signup.submit" }));
    const resend = await screen.findByRole("button", { name: "verifyEmail.resend" });
    expect((resend as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Solve challenge" })).toBeNull();
    await userEvent.click(resend);
    await screen.findByText("errors.turnstileRequired");
    expect((resend as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Solve challenge" }));
    expect((resend as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(resend);
    expect(fetch).toHaveBeenNthCalledWith(3, "/api/auth/email-otp/send-verification-otp", expect.objectContaining({ body: JSON.stringify({ email: "owner@example.invalid", type: "email-verification", turnstileToken: "fixture-challenge-token" }) }));
  });
  it.each(["login", "signup"] as const)("validates %s email on blur and clears it while editing", async mode => {
    render(<AuthCard mode={mode} />);
    const email = screen.getByLabelText(`${mode}.email`);
    await userEvent.type(email, "invalid"); expect(screen.queryByText(`${mode}.emailInvalid`)).toBeNull();
    await userEvent.tab(); expect(screen.getByText(`${mode}.emailInvalid`)).toBeTruthy();
    await userEvent.type(email, "@example.invalid"); expect(screen.queryByText(`${mode}.emailInvalid`)).toBeNull();
  });
  it("shows inline errors for an empty or invalid login and doesn't sign in", async () => {
    render(<AuthCard mode="login" />);
    await userEvent.click(screen.getByRole("button", { name: "login.submit" }));
    expect(screen.getByText("login.emailRequired")).toBeTruthy();
    expect(screen.getByText("login.passwordRequired")).toBeTruthy();
    expect(screen.getByLabelText("login.email").getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(screen.getByLabelText("login.email"));
    await userEvent.type(screen.getByLabelText("login.email"), "owner");
    await userEvent.type(screen.getByLabelText("login.password"), "password1!");
    await userEvent.click(screen.getByRole("button", { name: "login.submit" }));
    expect(screen.getByText("login.emailInvalid")).toBeTruthy();
    expect(screen.queryByText("login.passwordRequired")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["login", "signup"] as const)("preserves returnTo in the %s switch link", mode => {
    window.history.replaceState(null, "", "/?returnTo=%2Fclaim-demo%3Ftoken%3Dfixture");
    render(<AuthCard mode={mode} />);
    expect(screen.getByRole("link", { name: mode === "login" ? "login.createOne" : "signup.signIn" }).getAttribute("href")).toBe(`${mode === "login" ? "/en/signup" : "/en/login"}?returnTo=%2Fclaim-demo%3Ftoken%3Dfixture`);
  });
  it("mounts the configured signup challenge immediately", () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "fixture-site-key");
    render(<AuthCard mode="signup" />);
    expect(screen.getByTestId("challenge").getAttribute("data-site-key")).toBe("fixture-site-key");
  });
  it("keeps signup usable after a missing challenge token and submits once solved", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "fixture-site-key");
    render(<AuthCard mode="signup" />);
    await userEvent.type(screen.getByLabelText("signup.email"), "owner@example.invalid");
    await userEvent.type(screen.getByLabelText("signup.password"), "abcde1!f");
    await userEvent.click(screen.getByRole("button", { name: "signup.submit" }));
    expect(screen.getByText("errors.turnstileRequired")).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "signup.submit" }) as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Solve challenge" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/auth/sign-up/email", expect.objectContaining({ body: expect.stringContaining('"turnstileToken":"fixture-challenge-token"') })));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("shows signup criteria only after password focus and requires every criterion", async () => {
    render(<AuthCard mode="signup" />);
    expect(screen.queryByText("signup.passwordCriteria.minimumLength")).toBeNull();
    await userEvent.type(screen.getByLabelText("signup.email"), "owner@example.invalid");
    const password = screen.getByLabelText("signup.password");
    await userEvent.type(password, "abcdefgh");
    expect(screen.getByText("signup.passwordCriteria.minimumLength")).toBeTruthy();
    const submit = screen.getByRole("button", { name: "signup.submit" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    await userEvent.click(submit);
    expect(fetch).not.toHaveBeenCalled();
    expect(password.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(password);
    await userEvent.type(password, "1!");
    await userEvent.click(submit);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/auth/sign-up/email", expect.anything()));
  });
  it("keeps duplicate-account signup responses generic", async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ token: null, user: { id: "synthetic" } }));
    render(<AuthCard mode="signup" />);
    await userEvent.type(screen.getByLabelText("signup.email"), "Owner@Example.invalid");
    await userEvent.type(screen.getByLabelText("signup.password"), "abcde1!f");
    await userEvent.click(screen.getByRole("button", { name: "signup.submit" }));
    expect(await screen.findByText((_, element) => element?.tagName === "P" && element.textContent?.includes("verifyEmail.existingAccountHelp") === true)).toBeTruthy();
    expect(screen.queryByText("errors.accountExists")).toBeNull();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/auth/sign-up/email", expect.objectContaining({ body: expect.stringContaining('"email":"Owner@Example.invalid"') })));
  });
  it("submits the entered login email and renders credential errors", async () => {
    render(<AuthCard mode="login" />);
    await userEvent.type(screen.getByLabelText("login.email"), "Owner@Example.invalid");
    await userEvent.type(screen.getByLabelText("login.password"), "password1!");
    await userEvent.click(screen.getByRole("button", { name: "login.submit" }));
    expect(await screen.findByText("errors.incorrectCredentials")).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith("/api/auth/sign-in/email", expect.objectContaining({ body: JSON.stringify({ email: "Owner@Example.invalid", password: "password1!" }) }));
  });
});

it.each(["login", "signup"] as const)("records %s success only after the authentication API succeeds", async mode => {
  vi.mocked(fetch).mockResolvedValue(Response.json({ user: { id: "operator" } }));
  render(<AuthCard mode={mode} />);
  await userEvent.type(screen.getByLabelText(`${mode}.email`), "owner@example.invalid");
  await userEvent.type(screen.getByLabelText(`${mode}.password`), "Valid-Password-123!");
  await userEvent.click(screen.getByRole("button", { name: `${mode}.submit` }));
  await waitFor(() => expect(analytics.record).toHaveBeenCalledExactlyOnceWith(`web.auth.${mode}_succeeded`, { method: "email" }));
});

describe("Continue with Google", () => {
  it("stays hidden unless the server offers Google", () => {
    render(<AuthCard mode="signup" />);
    expect(screen.queryByRole("button", { name: "google.continue" })).toBeNull();
  });
  it.each(["login", "signup"] as const)("starts Google from %s and comes back with every query param", async mode => {
    window.history.replaceState(null, "", `/en/${mode}?returnTo=%2Fagent&source=calculator&plan=pro&error=access_denied`);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=fixture", redirect: true }));
    render(<AuthCard google mode={mode} />);
    expect(screen.getByText("errors.googleFailed")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "google.continue" }));
    const back = `/en/${mode}?returnTo=%2Fagent&source=calculator&plan=pro`;
    await waitFor(() => expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/auth/sign-in/social", expect.objectContaining({ method: "POST", body: JSON.stringify({ provider: "google", callbackURL: `${back}&google=login`, newUserCallbackURL: `${back}&google=signup`, errorCallbackURL: `${back}&google=error`, additionalData: { preferredLocale: "en" } }) })));
    expect(screen.queryByText("errors.googleFailed")).toBeNull();
    expect(analytics.record).not.toHaveBeenCalled();
  });
  it("starts Google once from the marketing site's link, so a reload or Back doesn't start it again", async () => {
    window.history.replaceState(null, "", "/fr/signup?provider=google&returnTo=%2Fagent&source=calculator");
    vi.mocked(fetch).mockResolvedValue(Response.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=fixture", redirect: true }));
    render(<AuthCard google mode="signup" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(`${window.location.pathname}${window.location.search}`).toBe("/fr/signup?returnTo=%2Fagent&source=calculator");
    cleanup();
    render(<AuthCard google mode="signup" />);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetch).toHaveBeenCalledOnce();
  });
  it("keeps the page's hash when it starts Google from the marketing site's link", async () => {
    window.history.replaceState(null, "", "/fr/signup?provider=google&source=calculator#plans");
    vi.mocked(fetch).mockResolvedValue(Response.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=fixture", redirect: true }));
    render(<AuthCard google mode="signup" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe("/fr/signup?source=calculator#plans");
  });
  it("doesn't start Google from the marketing site's link when Google sent an error back", async () => {
    window.history.replaceState(null, "", "/fr/signup?provider=google&google=error&error=state_mismatch");
    render(<AuthCard google mode="signup" />);
    expect(screen.getByText("errors.googleExpired")).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps the Google button busy after the flow starts, until the browser brings the page back from its cache", async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=fixture", redirect: true }));
    render(<AuthCard google mode="login" />);
    await userEvent.click(screen.getByRole("button", { name: "google.continue" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await new Promise(resolve => setTimeout(resolve, 20));
    const button = screen.getByRole("button", { name: "google.redirecting" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await userEvent.click(button);
    expect(fetch).toHaveBeenCalledOnce();
    act(() => { window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
    expect((screen.getByRole("button", { name: "google.continue" }) as HTMLButtonElement).disabled).toBe(false);
  });
  it("tells an unverified account holder to use their password", () => {
    window.history.replaceState(null, "", "/en/login?error=account_not_linked");
    render(<AuthCard google mode="login" />);
    expect(screen.getByText("errors.googleAccountNotLinked")).toBeTruthy();
  });
  it.each([
    ["state_mismatch", "/en/login?error=state_mismatch"],
    ["state_not_found", "/en/login?error=state_not_found"],
    ["state_invalid", "/en/login?error=state_invalid"],
    // A second tab or a cookie that didn't match sends the sign-in back to its own page.
    ["state_mismatch from its page", "/fr/signup?returnTo=%2Fagent&google=error&error=state_mismatch"],
  ] as const)("says an expired or crossed Google sign-in (%s) expired, with the Google button to start again", async (_code, url) => {
    window.history.replaceState(null, "", url);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=fixture", redirect: true }));
    render(<AuthCard google mode={url.includes("/signup") ? "signup" : "login"} />);
    expect(screen.getByText("errors.googleExpired")).toBeTruthy();
    expect(screen.queryByText("errors.googleFailed")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "google.continue" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/auth/sign-in/social", expect.anything()));
    expect(screen.queryByText("errors.googleExpired")).toBeNull();
  });
  it("reads any error Google sends back to its page as a Google error", () => {
    window.history.replaceState(null, "", "/fr/signup?returnTo=%2Fagent&google=error&error=temporarily_unavailable");
    render(<AuthCard google mode="signup" />);
    expect(screen.getByText("errors.googleFailed")).toBeTruthy();
    expect(screen.queryByText("errors.signInFailed")).toBeNull();
  });
  it.each([
    "/en/login?error=invalid_client&error_description=client+not+found",
    "/en/login?error=invalid_redirect&error_description=invalid+redirect+uri",
    "/en/login?error=unsupported_response_type",
    "/en/login?error=internal_server_error",
  ])("shows an error that didn't come from Google (%s) with the form, not as a Google error", async url => {
    window.history.replaceState(null, "", url);
    render(<AuthCard google mode="login" />);
    expect(screen.getByText("errors.signInFailed")).toBeTruthy();
    expect(screen.queryByText("errors.googleFailed")).toBeNull();
    expect(screen.queryByText("errors.googleExpired")).toBeNull();
    await userEvent.type(screen.getByLabelText("login.email"), "owner@example.invalid");
    await userEvent.type(screen.getByLabelText("login.password"), "password1!");
    await userEvent.click(screen.getByRole("button", { name: "login.submit" }));
    expect(await screen.findByText("errors.incorrectCredentials")).toBeTruthy();
    expect(screen.queryByText("errors.signInFailed")).toBeNull();
  });
  it("shows an error that didn't come from Google on a page that doesn't offer Google", () => {
    window.history.replaceState(null, "", "/en/login?error=invalid_client");
    render(<AuthCard mode="login" />);
    expect(screen.getByText("errors.signInFailed")).toBeTruthy();
  });
  it("clears an error that didn't come from Google once Google sign-in starts", async () => {
    window.history.replaceState(null, "", "/en/login?error=invalid_client");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=fixture", redirect: true }));
    render(<AuthCard google mode="login" />);
    await userEvent.click(screen.getByRole("button", { name: "google.continue" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(screen.queryByText("errors.signInFailed")).toBeNull();
  });
  it("shows an error and re-enables the button when Google sign-in cannot start", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ code: "PROVIDER_NOT_FOUND" }, { status: 404 }));
    render(<AuthCard google mode="login" />);
    await userEvent.click(screen.getByRole("button", { name: "google.continue" }));
    expect(await screen.findByText("errors.googleFailed")).toBeTruthy();
    expect((screen.getByRole("button", { name: "google.continue" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("the sign-up agreement line", () => {
  // react-i18next is mocked above, so the provider gets an instance with no interpolation to set.
  const onPartnerHost = (links: PartnerBranding["links"]) => render(
    <BrandingProvider i18n={{ options: {} } as unknown as I18nextInstance} initial={{ appName: "Bright Desk", logoUrl: null, final: true, partner: { faviconUrl: null, color: null, links } }}>
      <AuthCard mode="signup" />
    </BrandingProvider>,
  );

  it("links to a partner's own terms and privacy on its host", () => {
    onPartnerHost({ terms: "https://bright.example.test/terms", privacy: "https://bright.example.test/privacy", support: null });
    expect(screen.getByText("signup.legal.prefix", { exact: false })).toBeTruthy();
    expect(screen.getByRole("link", { name: "signup.legal.terms" }).getAttribute("href")).toBe("https://bright.example.test/terms");
    expect(screen.getByRole("link", { name: "signup.legal.privacy" }).getAttribute("href")).toBe("https://bright.example.test/privacy");
  });

  it.each([
    ["terms", { terms: null, privacy: "https://bright.example.test/privacy", support: null }],
    ["privacy", { terms: "https://bright.example.test/terms", privacy: null, support: null }],
  ] as const)("leaves the line out when a partner set no %s link", (_missing, links) => {
    onPartnerHost(links);
    expect(screen.queryByText("signup.legal.prefix", { exact: false })).toBeNull();
    expect(screen.queryByRole("link", { name: "signup.legal.terms" })).toBeNull();
    expect(screen.queryByRole("link", { name: "signup.legal.privacy" })).toBeNull();
  });

  it("keeps the host's terms and privacy on the host's domain", () => {
    render(<AuthCard mode="signup" />);
    expect(screen.getByRole("link", { name: "signup.legal.terms" }).getAttribute("href")).toMatch(/^https:\/\/lobbystack\.com\/(en\/)?terms\/$/);
    expect(screen.getByRole("link", { name: "signup.legal.privacy" }).getAttribute("href")).toMatch(/^https:\/\/lobbystack\.com\/(en\/)?privacy\/$/);
  });
});

describe("passkey sign-in", () => {
  const signedIn = () => { const assign = vi.fn(); vi.stubGlobal("location", { ...window.location, assign, search: "", origin: window.location.origin }); return assign; };

  it("offers a passkey on the login page only, and never on a partner's host", () => {
    const { rerender } = render(<AuthCard mode="login" passkey />);
    expect(screen.getByRole("button", { name: "passkey.signIn" })).toBeTruthy();
    // It sits under the same "or" divider as Google, above the email form.
    expect(screen.getByText("google.or")).toBeTruthy();
    rerender(<AuthCard mode="signup" passkey />);
    expect(screen.queryByRole("button", { name: "passkey.signIn" })).toBeNull();
    rerender(<AuthCard mode="login" partner={{ returnTo: "/partner" }} passkey />);
    expect(screen.queryByRole("button", { name: "passkey.signIn" })).toBeNull();
    rerender(<AuthCard mode="login" />);
    expect(screen.queryByRole("button", { name: "passkey.signIn" })).toBeNull();
  });

  it("signs in with the passkey, records the method, and opens the dashboard", async () => {
    const assign = signedIn();
    passkeyClient.signIn.mockResolvedValue({ data: { session: { token: "session" } }, error: null });
    render(<AuthCard mode="login" passkey />);
    await userEvent.click(screen.getByRole("button", { name: "passkey.signIn" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(passkeyClient.signIn).toHaveBeenCalledWith(undefined);
    expect(analytics.record).toHaveBeenCalledWith("web.auth.login_succeeded", { method: "passkey" });
  });

  it("says nothing when the person closes the browser's prompt, and reports any other failure", async () => {
    const assign = signedIn();
    passkeyClient.signIn.mockResolvedValueOnce({ data: null, error: { code: "ERROR_CEREMONY_ABORTED", message: "Cancelled", status: 400 } });
    render(<AuthCard mode="login" passkey />);
    await userEvent.click(screen.getByRole("button", { name: "passkey.signIn" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "passkey.signIn" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText("errors.passkeyFailed")).toBeNull();
    passkeyClient.signIn.mockResolvedValueOnce({ data: null, error: { code: "AUTHENTICATION_FAILED", message: "Failed", status: 401 } });
    await userEvent.click(screen.getByRole("button", { name: "passkey.signIn" }));
    expect(await screen.findByText("errors.passkeyFailed")).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it("tells the person nothing was used when the browser's prompt is dismissed or has no passkey to offer", async () => {
    const assign = signedIn();
    // The browser's "not allowed": the prompt was closed, it timed out, or this site has no passkey.
    passkeyClient.signIn.mockResolvedValue({ data: null, error: { code: "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY", message: "x", status: 400 } });
    render(<AuthCard mode="login" passkey />);
    await userEvent.click(screen.getByRole("button", { name: "passkey.signIn" }));
    expect(await screen.findByText("errors.passkeyNotChosen")).toBeTruthy();
    expect(screen.queryByText("errors.passkeyFailed")).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it("explains when the browser won't use a passkey on this address", async () => {
    signedIn();
    passkeyClient.signIn.mockResolvedValue({ data: null, error: { code: "ERROR_INVALID_RP_ID", message: "x", status: 400 } });
    render(<AuthCard mode="login" passkey />);
    await userEvent.click(screen.getByRole("button", { name: "passkey.signIn" }));
    expect(await screen.findByText("errors.passkeyWrongAddress")).toBeTruthy();
    expect(screen.queryByText("errors.passkeyFailed")).toBeNull();
  });

  it("lets the browser suggest a saved passkey in the email field when it can", async () => {
    const assign = signedIn();
    vi.stubGlobal("PublicKeyCredential", { isConditionalMediationAvailable: async () => true });
    passkeyClient.signIn.mockResolvedValue({ data: { session: { token: "session" } }, error: null });
    render(<AuthCard mode="login" passkey />);
    expect(screen.getByLabelText("login.email").getAttribute("autocomplete")).toBe("username webauthn");
    await waitFor(() => expect(passkeyClient.signIn).toHaveBeenCalledWith({ autoFill: true }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  });

  it("does not start a background request when the browser can't suggest passkeys", async () => {
    vi.stubGlobal("PublicKeyCredential", { isConditionalMediationAvailable: async () => false });
    render(<AuthCard mode="login" passkey />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(passkeyClient.signIn).not.toHaveBeenCalled();
  });
});
