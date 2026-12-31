import { NavbarAuthLinks } from "@/marketing/components/NavbarAuthLinks"
import { GithubIcon } from "@/marketing/components/GithubIcon"
import {
  NavbarDesktopMenu,
  NavbarMobileMenu,
} from "@/marketing/components/NavbarMenus"
import { navbarLabels } from "@/marketing/components/navbar-labels"
import { localizePath, type Locale } from "@/marketing/i18n"

type NavbarProps = {
  locale?: Locale
}

export function Navbar({ locale = "en" }: NavbarProps) {
  const copy = navbarLabels[locale]

  return (
    // Pagefind skips <nav> on its own; data-pagefind-ignore keeps the header's other links out of search excerpts.
    <header className="site-header sticky top-0 z-50 w-full border-b border-border/60" data-pagefind-ignore="">
      {/* On desktop the nav takes the middle column of three, so it stays centered whatever the side columns hold. */}
      <div className="mx-auto flex h-16 max-w-site items-center justify-between px-6 lg:grid lg:grid-cols-[1fr_auto_1fr] lg:gap-6">
        {/* Logo */}
        <a
          href={localizePath(locale, "/")}
          className="flex shrink-0 items-center justify-self-start focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <img
            src="/lobbystack-logo.svg"
            alt="LobbyStack"
            width={155}
            height={43}
            decoding="async"
            className="h-7 w-auto"
          />
        </a>

        {/* Desktop Nav. French, Spanish and Serbian labels need about 850px beside the logo and buttons, so tablets get the menu. */}
        <NavbarDesktopMenu locale={locale} />

        {/* Desktop CTAs */}
        <div className="hidden justify-self-end lg:block">
          <NavbarAuthLinks
            locale={locale}
            copy={copy}
            placement="navbar"
            lead={
              <a
                href="https://github.com/lobbystack/lobbystack"
                target="_blank"
                rel="noopener noreferrer"
                aria-label={copy.github}
                title={copy.github}
                className="inline-flex size-9 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                data-ph-capture-attribute-section="navbar"
                data-ph-capture-attribute-action="view_github"
                data-ph-capture-attribute-destination="https://github.com/lobbystack/lobbystack"
              >
                <GithubIcon className="size-[18px]" />
              </a>
            }
          />
        </div>

        {/* Mobile menu: sub-navigation mounts lazily when opened. */}
        <NavbarMobileMenu locale={locale} />
      </div>
    </header>
  )
}
