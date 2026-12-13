"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronsUpDown, Contrast, LogOut, Plus, XIcon } from "lucide-react";

import type { PageIntroKey, PartnerRole } from "@lobbystack/shared";
import { AnimatedNavigationIcon } from "@/components/animated-navigation-icon";
import { useBranding } from "@/components/branding-provider";
import { Main } from "@/components/layout/main";
import { BusinessDashboardRow, ConsoleSwitchMenu } from "@/components/navigation/console-switch";
import { MenuGroup, MenuNavigationContext, MenuRow } from "@/components/navigation/menu-parts";
import { useMenuHistory } from "@/components/navigation/mobile-navigation";
import { TabBar } from "@/components/navigation/mobile-tab-bar";
import { PageIntrosProvider } from "@/components/page-intros/page-intros-provider";
import { PartnerConsoleContext, type ConsolePartner } from "@/components/partner-shell-context";
import { PartnerSetupGuide, type PartnerSetupGuideData } from "@/components/partner-setup-guide";
import { SiteHeader } from "@/components/site-header";
import { useTheme } from "@/components/theme-provider";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { BoxIcon } from "@/components/ui/box";
import { BriefcaseBusinessIcon } from "@/components/ui/briefcase-business";
import { CreditCardIcon } from "@/components/ui/credit-card";
import { KeyIcon } from "@/components/ui/key";
import { LayoutPanelTopIcon } from "@/components/ui/layout-panel-top";
import { PaletteIcon } from "@/components/ui/palette";
import { ProjectorIcon } from "@/components/ui/projector";
import { ReceiptIcon } from "@/components/ui/receipt";
import { SettingsIcon } from "@/components/ui/settings";
import { UsersIcon } from "@/components/ui/users";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from "@/components/ui/item";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { useIsMobile } from "@/hooks/use-mobile";
import { useSignOut } from "@/hooks/use-sign-out";
import { buildPartnerLoginPath } from "@/lib/auth-return-to";

export { useConsolePartner, type ConsolePartner } from "@/components/partner-shell-context";

type PartnerShellProps = {
  children: React.ReactNode;
  partner: ConsolePartner;
  /** Every partner whose console opens here, for the switcher: on a partner's host, only that partner. */
  partners: ConsolePartner[];
  sidebarOpen: boolean;
  /** Whether owners get the Billing page: while the deployment bills partners for tiers, or once the host set the partner's pool. */
  billingPage?: boolean;
  /** Whether owners get the Payments page: the deployment has Stripe Connect. Without it partners bill their businesses themselves. */
  payments?: boolean;
  /** Whether the sidebar links to the business dashboard: the person is on a business's team on this domain. */
  businessDashboard?: boolean;
  /**
   * The help a new partner gets: the intro cards the person closed, or null
   * when no card may show, and whether the setup guide shows, with the guide
   * the layout read. The browser end-to-end server turns both off unless a
   * spec asks for them.
   */
  guidance?: { seenPageIntros: readonly PageIntroKey[] | null; setupGuide: { initial: PartnerSetupGuideData | null } | null };
  user: { email: string };
};

/** The partner console's frame: the partner switcher, the way back to the dashboard, its pages for the person's role, the account menu and the setup guide. */
export function PartnerShell({ billingPage = false, businessDashboard = false, children, guidance, partner, partners, payments = false, sidebarOpen, user }: PartnerShellProps) {
  const { t } = useTranslation(["partner", "common"]);
  const pathname = usePathname();
  const contentScrollRef = useRef<HTMLElement>(null);
  const isMobile = useIsMobile();

  useLayoutEffect(() => {
    const contentScroll = contentScrollRef.current;
    if (contentScroll) contentScroll.scrollTop = 0;
  }, [pathname]);

  return (
    <PartnerConsoleContext.Provider value={partner}>
      {/* The setup guide sends a new partner from page to page, so each page's card opens on its first visit. */}
      <PageIntrosProvider onePerVisit={false} partnerId={partner.partnerId} seen={guidance?.seenPageIntros ?? null}>
        {/* On phones the bottom padding keeps the content above the tab bar. */}
        <div className="flex h-svh w-full flex-col overflow-hidden bg-background max-md:pb-[calc(3.5rem+env(safe-area-inset-bottom))]">
          <a href="#partner-main-content" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:rounded-xl focus:bg-background focus:p-4">{t("common:accessibility.skipToContent")}</a>
          <SidebarProvider
            className="relative min-h-0 flex-1 overflow-hidden"
            // The server reads the same cookie, so both renders agree on the sidebar state.
            defaultOpen={sidebarOpen}
            style={{ "--sidebar-width": "16rem" } as React.CSSProperties}
          >
            {/* Phones get the tab bar and its menu sheet in place of the sidebar, as the dashboard does. */}
            {isMobile ? null : <Sidebar className="absolute inset-y-0 h-full" collapsible="icon" variant="sidebar">
              <SidebarHeader>
                <PartnerSwitcher partner={partner} partners={partners} />
                {/* The way back to the dashboard, as the dashboard's Partner console row comes here. */}
                {businessDashboard ? <ConsoleSwitchMenu><BusinessDashboardRow /></ConsoleSwitchMenu> : null}
              </SidebarHeader>
              <SidebarContent>
                <PartnerNavigation billingPage={billingPage} partnerId={partner.partnerId} payments={payments} role={partner.role} />
              </SidebarContent>
              <SidebarFooter>
                <PartnerUserMenu email={user.email} />
              </SidebarFooter>
              <SidebarRail />
            </Sidebar>}
            <SidebarInset
              ref={contentScrollRef}
              className="@container/content min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain"
            >
              <SiteHeader fixed />
              <Main id="partner-main-content" tabIndex={-1} className="flex flex-1 flex-col">
                {children}
              </Main>
            </SidebarInset>
            <PartnerMobileNavigation billingPage={billingPage} businessDashboard={businessDashboard} partner={partner} partners={partners} payments={payments} user={user} />
          </SidebarProvider>
          {guidance?.setupGuide ? <PartnerSetupGuide initial={guidance.setupGuide.initial} /> : null}
        </div>
      </PageIntrosProvider>
    </PartnerConsoleContext.Provider>
  );
}

type NavigationOptions = { billingPage: boolean; partnerId: string; payments: boolean; role: PartnerRole };

/** The console's pages for the person's role, in the sidebar's order. */
function usePartnerNavItems({ billingPage, partnerId, payments, role }: NavigationOptions) {
  const { t } = useTranslation("partner");
  // Members don't see prices or the Stripe connection, and only owners manage Stripe and see Billing: the partner's tier while the deployment bills tiers, or the pool the host set. Payments needs Stripe Connect on the deployment. The server refuses the same.
  return [
    { href: `/partner/${partnerId}/businesses`, label: t("nav.businesses"), icon: BriefcaseBusinessIcon },
    { href: `/partner/${partnerId}/templates`, label: t("nav.templates"), icon: LayoutPanelTopIcon },
    { href: `/partner/${partnerId}/demos`, label: t("nav.demos"), icon: ProjectorIcon },
    ...(role === "member" ? [] : [{ href: `/partner/${partnerId}/packages`, label: t("nav.packages"), icon: BoxIcon }]),
    { href: `/partner/${partnerId}/branding`, label: t("nav.branding"), icon: PaletteIcon },
    { href: `/partner/${partnerId}/team`, label: t("nav.team"), icon: UsersIcon },
    { href: `/partner/${partnerId}/api-keys`, label: t("nav.apiKeys"), icon: KeyIcon },
    ...(payments && role === "owner" ? [{ href: `/partner/${partnerId}/payments`, label: t("nav.stripe"), icon: CreditCardIcon }] : []),
    ...(billingPage && role === "owner" ? [{ href: `/partner/${partnerId}/billing`, label: t("nav.billing"), icon: ReceiptIcon }] : []),
    { href: `/partner/${partnerId}/settings`, label: t("nav.settings"), icon: SettingsIcon },
  ];
}

/** How many of the console's pages get a tab on a phone. The rest are under Menu. */
const PHONE_TABS = 3;

/**
 * The console's navigation below the md breakpoint, built like the
 * dashboard's: a bottom tab bar with Businesses, Templates and Demos, and a
 * full-screen menu sheet behind Menu with the partner switcher, the way back
 * to the business dashboard, the other pages and the account menu.
 */
function PartnerMobileNavigation({ billingPage, businessDashboard, partner, partners, payments, user }: { billingPage: boolean; businessDashboard: boolean; partner: ConsolePartner; partners: ConsolePartner[]; payments: boolean; user: { email: string } }) {
  const { t } = useTranslation(["partner", "nav", "common"]);
  const pathname = usePathname();
  const menu = useMenuHistory();
  const isMobile = useIsMobile();
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const { resolvedTheme, setTheme } = useTheme();
  const signOut = useSignOut();
  const onPartnerHost = useBranding().partner !== null;
  const items = usePartnerNavItems({ billingPage, partnerId: partner.partnerId, payments, role: partner.role });
  const { closeThen, open } = menu;
  // Turning a tablet to the sidebar's width closes the sheet.
  useEffect(() => { if (!isMobile && open) closeThen(); }, [closeThen, isMobile, open]);
  const icon = (Icon: (typeof items)[number]["icon"]) => <Icon aria-hidden="true" className="size-4 shrink-0 [&_svg]:size-4" size={16} />;
  return (
    <>
      <TabBar menuButtonRef={menuButtonRef} menuOpen={open} onOpenMenu={menu.show} tabs={items.slice(0, PHONE_TABS)} />
      <Sheet onOpenChange={(next) => { if (!next) closeThen(); }} open={open}>
        <SheetContent
          className="inset-0 h-dvh max-h-dvh gap-0 border-t-0 bg-sidebar p-0 text-sidebar-foreground duration-300 ease-out motion-reduce:transition-none data-[side=bottom]:data-ending-style:translate-y-full data-[side=bottom]:data-starting-style:translate-y-full"
          data-mobile-menu=""
          finalFocus={menuButtonRef}
          showCloseButton={false}
          side="bottom"
        >
          <SheetTitle className="sr-only">{t("nav:mobileNav.menu")}</SheetTitle>
          <div className="flex shrink-0 items-center gap-2 border-b border-sidebar-border px-2 pt-[calc(env(safe-area-inset-top)+0.5rem)] pb-2">
            <div className="min-w-0 flex-1"><PartnerSwitcher partner={partner} partners={partners} /></div>
            <SheetClose render={<Button className="shrink-0" size="icon" variant="ghost" />}>
              <XIcon />
              <span className="sr-only">{t("common:accessibility.close")}</span>
            </SheetClose>
          </div>
          <MenuNavigationContext.Provider value={menu.navigate}>
            {/* Rows are a phone's tap height, and their links close the sheet as the page opens. */}
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)] [&_[data-sidebar=menu-button]]:h-11">
              <MenuGroup>
                {businessDashboard ? <BusinessDashboardRow /> : null}
                {items.slice(PHONE_TABS).map((item) => <MenuRow active={pathname === item.href} href={item.href} key={item.href} label={item.label} leading={icon(item.icon)} title={item.label} />)}
              </MenuGroup>
              <Separator className="mx-5 w-auto! bg-sidebar-border" />
              <SidebarGroup aria-label={t("partner:shell.userMenu", { email: user.email })} data-account-section="" role="group">
                <SidebarMenu>
                  <SidebarMenuItem className="flex h-11 items-center gap-2 px-3 type-body-muted" data-account-email="">
                    <span className="-mx-1"><Initial value={user.email} /></span>
                    <span className="min-w-0 truncate" title={user.email}>{user.email}</span>
                  </SidebarMenuItem>
                  <SidebarMenuItem>
                    <SidebarMenuButton onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
                      <Contrast />
                      <span className="min-w-0 truncate">{t("nav:sidebar.toggleTheme")}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  <SidebarMenuItem>
                    <SidebarMenuButton onClick={() => closeThen(() => void signOut(onPartnerHost ? undefined : buildPartnerLoginPath("/partner")))}>
                      <LogOut />
                      <span className="min-w-0 truncate">{t("nav:sidebar.signOut")}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                </SidebarMenu>
              </SidebarGroup>
            </div>
          </MenuNavigationContext.Provider>
        </SheetContent>
      </Sheet>
    </>
  );
}

function PartnerNavigation({ billingPage, partnerId, payments, role }: NavigationOptions) {
  const pathname = usePathname();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const [hoveredItem, setHoveredItem] = useState<string | null>(null);
  const items = usePartnerNavItems({ billingPage, partnerId, payments, role });
  return (
    <SidebarGroup>
      <SidebarMenu>
        {items.map((item) => (
          <SidebarMenuItem key={item.href}>
            <SidebarMenuButton
              isActive={pathname === item.href}
              onMouseEnter={() => setHoveredItem(item.href)}
              onMouseLeave={() => setHoveredItem(null)}
              onFocus={() => setHoveredItem(item.href)}
              onBlur={() => setHoveredItem(null)}
              {...(!isMobile ? { render: <Link href={item.href} /> } : {})}
              tooltip={item.label}
              onClick={() => { if (isMobile) { router.push(item.href); setOpenMobile(false); } }}
            >
              <AnimatedNavigationIcon icon={item.icon} hovered={hoveredItem === item.href} />
              <span>{item.label}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </SidebarGroup>
  );
}

function Initial({ value }: { value: string }) {
  return (
    <Avatar aria-hidden="true" size="sm">
      <AvatarFallback>{value.trim().charAt(0).toUpperCase() || "?"}</AvatarFallback>
    </Avatar>
  );
}

function PartnerSwitcher({ partner, partners }: { partner: ConsolePartner; partners: ConsolePartner[] }) {
  const { t } = useTranslation("partner");
  const { isMobile } = useSidebar();
  // Partner signup stays on the host's domain, so a partner's host doesn't offer it.
  const onPartnerHost = useBranding().partner !== null;
  return (
    <SidebarMenu className="group-data-[collapsible=icon]:hidden">
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t("shell.switchPartner")}
            render={
              <Item
                className="w-full gap-2 rounded-lg px-2 py-2 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground data-[popup-open=true]:bg-sidebar-accent data-[popup-open=true]:text-sidebar-accent-foreground"
                render={<button type="button" />}
                size="xs"
              />
            }
          >
            <ItemMedia><Initial value={partner.name} /></ItemMedia>
            <ItemContent className="min-w-0">
              <ItemTitle className="ph-mask block w-full truncate text-left">{partner.name}</ItemTitle>
            </ItemContent>
            <ItemActions><ChevronsUpDown className="size-4 text-muted-foreground" /></ItemActions>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-56" side={isMobile ? "bottom" : "right"} sideOffset={4}>
            <DropdownMenuGroup>
              {partners.map((option) => (
                <DropdownMenuItem key={option.partnerId} render={<Link href={`/partner/${option.partnerId}/businesses`} />}>
                  {option.partnerId === partner.partnerId ? <Check className="size-4" /> : <span className="size-4" />}
                  <span className="ph-mask truncate">{option.name}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            {onPartnerHost ? null : <>
              <DropdownMenuSeparator />
              <DropdownMenuItem render={<Link href="/partner/signup" />}>
                <Plus className="size-4" />
                {t("shell.signUpAnother")}
              </DropdownMenuItem>
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function PartnerUserMenu({ email }: { email: string }) {
  const { t } = useTranslation(["partner", "nav"]);
  const [open, setOpen] = useState(false);
  const { isMobile } = useSidebar();
  const { resolvedTheme, setTheme } = useTheme();
  const signOut = useSignOut();
  // Signing out on the host's domain lands on White Label's sign-in; a partner's host keeps the dashboard's.
  const onPartnerHost = useBranding().partner !== null;
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger
            aria-expanded={open}
            aria-label={t("partner:shell.userMenu", { email })}
            render={<SidebarMenuButton className="data-[popup-open=true]:bg-sidebar-accent data-[popup-open=true]:text-sidebar-accent-foreground" size="lg" />}
          >
            <Initial value={email} />
            <div className="grid flex-1 text-start">
              <span className="truncate type-body">{email}</span>
            </div>
            <ChevronsUpDown className="ms-auto size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-56" side={isMobile ? "bottom" : "right"} sideOffset={4}>
            <DropdownMenuItem closeOnClick={false} onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
              <Contrast />
              {t("nav:sidebar.toggleTheme")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void signOut(onPartnerHost ? undefined : buildPartnerLoginPath("/partner"))} variant="destructive">
              <LogOut />
              {t("nav:sidebar.signOut")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
