"use client";

import Link from "next/link";
import { Handshake, LayoutDashboard, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { useMenuLinkClick } from "./menu-parts";

/**
 * The one-click switch between a business's dashboard and the partner
 * console, for a partner member. It sits under the switcher at the top of
 * each sidebar, so it shows without opening a menu. On the collapsed rail
 * it's an icon with a tooltip.
 */
function ConsoleSwitchRow({ href, icon: Icon, label, onSelect }: { href: string; icon: LucideIcon; label: string; onSelect?: (() => void) | undefined }) {
  const onLinkClick = useMenuLinkClick();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        data-console-switch=""
        onClick={(event: React.MouseEvent) => {
          onSelect?.();
          onLinkClick(event, href);
        }}
        render={<Link href={href} />}
        tooltip={label}
      >
        <Icon />
        <span className="min-w-0 truncate">{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** From the dashboard to the partner console. `onLeave` ends the person's open of a partner's business as they go. */
export function PartnerConsoleRow({ onLeave }: { onLeave?: (() => void) | undefined }) {
  const { t } = useTranslation("nav");
  return <ConsoleSwitchRow href="/partner" icon={Handshake} label={t("sidebar.partnerConsole")} onSelect={onLeave} />;
}

/** From the partner console back to the business dashboard. The dashboard's own layout replaces the console's, phone sheet included. */
export function BusinessDashboardRow() {
  const { t } = useTranslation("partner");
  return <ConsoleSwitchRow href="/" icon={LayoutDashboard} label={t("shell.businessDashboard")} />;
}

/** A row on its own, as the sidebars' headers hold it. */
export function ConsoleSwitchMenu({ children }: { children: React.ReactNode }) {
  return <SidebarMenu>{children}</SidebarMenu>;
}
