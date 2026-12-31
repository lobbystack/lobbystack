"use client"

import { useState } from "react"
import { GithubIcon } from "@/marketing/components/GithubIcon"
import { NavbarAuthLinks } from "@/marketing/components/NavbarAuthLinks"
import { navbarLabels } from "@/marketing/components/navbar-labels"
import { localizeHref, type Locale } from "@/marketing/i18n"
import { featureIcons } from "@/marketing/lib/feature-icons"
import { featureGroups, featureIndexCopy, featureLink } from "@/marketing/lib/feature-index"
import { cn } from "@/marketing/lib/utils"
import {
  NavigationMenu,
  NavigationMenuContent,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
  NavigationMenuTrigger,
  navigationMenuTriggerStyle,
} from "@/marketing/components/ui/navigation-menu"
import { Separator } from "@/marketing/components/ui/separator"
import {
  ArrowRight,
  BookOpen,
  Building2,
  Calculator,
  ChevronDown,
  CloudHail,
  DoorOpen,
  ExternalLink,
  Gift,
  Hammer,
  History,
  Home,
  KeyRound,
  Menu,
  Moon,
  Newspaper,
  Scissors,
  Server,
  Stethoscope,
  Tag,
  WashingMachine,
  Wind,
  Wrench,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react"

type NavChildLink = {
  label: string
  /** One line under the label. */
  description?: string
  href: string
  external?: boolean
  icon?: LucideIcon
}

type NavColumn = {
  title: string
  links: NavChildLink[]
  highlighted?: boolean
}

type NavLink =
  | (NavChildLink & { type: "link" })
  | {
      type: "group"
      label: string
      columns: NavColumn[]
      /** A link under the columns, such as the whole list. */
      footer?: NavChildLink
    }

const solutionLabelMap = {
  en: {
    solutions: "Top Uses",
    industries: "By Industry",
    aiPhoneAnswering: "AI phone answering",
    aiAppointmentScheduler: "AI appointment scheduler",
    homeServices: "Home services",
    afterHours: "After-hours answering",
    dental: "Dental offices",
    salons: "Salons and spas",
    selfHosted: "Self-hosted AI receptionist",
    whiteLabel: "White-label AI receptionist",
    trades: "By Trade",
    plumbers: "Plumbers",
    hvac: "HVAC",
    electricians: "Electricians",
    garageDoor: "Garage door repair",
    applianceRepair: "Appliance repair",
    restoration: "Restoration",
    locksmiths: "Locksmiths",
    roofing: "Roofing",
    propertyManagement: "Property management",
  },
  fr: {
    solutions: "Solutions",
    industries: "Industries",
    aiPhoneAnswering: "Réponse téléphonique IA",
    aiAppointmentScheduler: "Planification de rendez‑vous IA",
    homeServices: "Services à domicile",
    afterHours: "Réponse hors horaires",
    dental: "Cabinets dentaires",
    salons: "Salons et spas",
    selfHosted: "Réceptionniste IA auto-hébergé",
    whiteLabel: "Réceptionniste IA en marque blanche",
    trades: "Métiers",
    plumbers: "Plombiers",
    hvac: "CVC",
    electricians: "Électriciens",
    garageDoor: "Réparation de portes de garage",
    applianceRepair: "Réparation d'électroménagers",
    restoration: "Restauration",
    locksmiths: "Serruriers",
    roofing: "Toiture",
    propertyManagement: "Gestion immobilière",
  },
  es: {
    solutions: "Usos principales",
    industries: "Por sector",
    aiPhoneAnswering: "Atención telefónica con IA",
    aiAppointmentScheduler: "Agenda de citas con IA",
    homeServices: "Servicios del hogar",
    afterHours: "Atención fuera de horario",
    dental: "Clínicas dentales",
    salons: "Salones y spas",
    selfHosted: "Recepcionista con IA autoalojada",
    whiteLabel: "Recepcionista con IA de marca blanca",
    trades: "Por oficio",
    plumbers: "Plomeros",
    hvac: "Climatización",
    electricians: "Electricistas",
    garageDoor: "Reparación de puertas de garaje",
    applianceRepair: "Reparación de electrodomésticos",
    restoration: "Restauración de daños",
    locksmiths: "Cerrajeros",
    roofing: "Techos",
    propertyManagement: "Administración de propiedades",
  },
  sr: {
    solutions: "Najčešće primene",
    industries: "Po delatnosti",
    aiPhoneAnswering: "AI javljanje na telefon",
    aiAppointmentScheduler: "AI zakazivanje termina",
    homeServices: "Kućne usluge",
    afterHours: "Pozivi van radnog vremena",
    dental: "Stomatološke ordinacije",
    salons: "Saloni i spa centri",
    selfHosted: "Samostalno hostovan AI recepcioner",
    whiteLabel: "White-label AI recepcioner",
    trades: "Po zanatu",
    plumbers: "Vodoinstalateri",
    hvac: "Grejanje i klimatizacija",
    electricians: "Električari",
    garageDoor: "Popravka garažnih vrata",
    applianceRepair: "Popravka kućnih aparata",
    restoration: "Sanacija šteta",
    locksmiths: "Bravari",
    roofing: "Krovopokrivači",
    propertyManagement: "Upravljanje nekretninama",
  },
} satisfies Record<Locale, Record<string, string>>

const resourceLinks = (locale: Locale) =>
  [
    { label: navbarLabels[locale].blog, href: "/blog/", icon: Newspaper },
    { label: navbarLabels[locale].changelog, href: "/changelog/", icon: History },
    {
      label: navbarLabels[locale].helpCenter,
      href: "https://docs.lobbystack.com/introduction",
      external: true,
      icon: BookOpen,
    },
    {
      label: navbarLabels[locale].calculator,
      href: "/missed-call-revenue-calculator/",
      icon: Calculator,
    },
    {
      label: navbarLabels[locale].affiliateProgram,
      href: "/affiliate-program/",
      icon: Gift,
    },
  ] satisfies NavChildLink[]

const productColumns = (locale: Locale): NavColumn[] => {
  const copy = featureIndexCopy[locale]
  return featureGroups.slice(0, 4).map((group) => ({
    title: copy.groups[group.id],
    links: group.features.map((id) => ({
      label: copy.features[id].title,
      description: copy.features[id].tagline,
      href: featureLink(locale, id).href,
      icon: featureIcons[id],
    })),
  }))
}

const solutionLinks = (locale: Locale) =>
  [
    {
      label: solutionLabelMap[locale].afterHours,
      href: "/solutions/after-hours-answering-service/",
      icon: Moon,
    },
    {
      label: solutionLabelMap[locale].selfHosted,
      href: "/solutions/self-hosted-ai-receptionist/",
      icon: Server,
    },
    {
      label: solutionLabelMap[locale].whiteLabel,
      href: "/white-label/",
      icon: Tag,
    },
  ] satisfies NavChildLink[]

const industryLinks = (locale: Locale) =>
  [
    {
      label: solutionLabelMap[locale].homeServices,
      href: "/solutions/ai-receptionist-for-home-services/",
      icon: Home,
    },
    {
      label: solutionLabelMap[locale].dental,
      href: "/solutions/ai-receptionist-for-dental-offices/",
      icon: Stethoscope,
    },
    {
      label: solutionLabelMap[locale].salons,
      href: "/solutions/ai-receptionist-for-salons-and-spas/",
      icon: Scissors,
    },
  ] satisfies NavChildLink[]

const tradeLinks = (locale: Locale) =>
  [
    {
      label: solutionLabelMap[locale].plumbers,
      href: "/solutions/ai-receptionist-for-plumbers/",
      icon: Wrench,
    },
    {
      label: solutionLabelMap[locale].hvac,
      href: "/solutions/ai-receptionist-for-hvac/",
      icon: Wind,
    },
    {
      label: solutionLabelMap[locale].electricians,
      href: "/solutions/ai-receptionist-for-electricians/",
      icon: Zap,
    },
    {
      label: solutionLabelMap[locale].garageDoor,
      href: "/solutions/ai-receptionist-for-garage-door-repair/",
      icon: DoorOpen,
    },
    {
      label: solutionLabelMap[locale].applianceRepair,
      href: "/solutions/ai-receptionist-for-appliance-repair/",
      icon: WashingMachine,
    },
    {
      label: solutionLabelMap[locale].restoration,
      href: "/solutions/ai-receptionist-for-restoration-companies/",
      icon: Hammer,
    },
    {
      label: solutionLabelMap[locale].locksmiths,
      href: "/solutions/ai-receptionist-for-locksmiths/",
      icon: KeyRound,
    },
    {
      label: solutionLabelMap[locale].roofing,
      href: "/solutions/roofing-answering-service/",
      icon: CloudHail,
    },
    {
      label: solutionLabelMap[locale].propertyManagement,
      href: "/solutions/property-management-answering-service/",
      icon: Building2,
    },
  ] satisfies NavChildLink[]

const solutionColumns = (locale: Locale): NavColumn[] => {
  const trades = tradeLinks(locale)
  return [
    {
      title: solutionLabelMap[locale].solutions,
      links: solutionLinks(locale),
    },
    ...(trades.length > 0
      ? [{ title: solutionLabelMap[locale].trades, links: trades, highlighted: true }]
      : []),
    {
      title: solutionLabelMap[locale].industries,
      links: industryLinks(locale),
    },
  ]
}

const navLinks = (locale: Locale): NavLink[] => [
  {
    type: "group",
    label: navbarLabels[locale].product,
    columns: productColumns(locale),
    footer: { label: navbarLabels[locale].allFeatures, href: "/features/" },
  },
  {
    type: "group",
    label: navbarLabels[locale].solutions,
    columns: solutionColumns(locale),
  },
  {
    type: "group",
    label: navbarLabels[locale].resources,
    columns: [
      {
        title: navbarLabels[locale].resources,
        links: resourceLinks(locale),
      },
    ],
  },
  { type: "link", label: navbarLabels[locale].pricing, href: "/pricing/" },
]

export function NavbarDesktopMenu({ locale }: { locale: Locale }) {
  const links = navLinks(locale)

  return (
    <NavigationMenu align="center" className="hidden lg:flex">
      <NavigationMenuList>
        {links.map((link) => (
          <NavigationMenuItem key={link.label}>
            {link.type === "group" ? (
              <>
                <NavigationMenuTrigger>{link.label}</NavigationMenuTrigger>
                {/* Mounted lazily only when opened so closed mega-menus and their SVGs stay out of SSR HTML. */}
                <NavigationMenuContent
                  className={cn(
                    "grid min-w-56 gap-3 p-1.5",
                    link.columns.length === 2 && "w-[31rem] grid-cols-2",
                    link.columns.length === 3 &&
                      "grid-cols-[minmax(13rem,max-content)_minmax(13rem,max-content)_minmax(13rem,max-content)] gap-x-8 p-4",
                    link.columns.length === 4 &&
                      "grid-cols-[repeat(2,minmax(13rem,max-content))] gap-x-8 p-4"
                  )}
                >
                  {link.columns.map((column, columnIndex) => (
                    <div
                      key={`${column.title || "column"}-${columnIndex}`}
                      className={cn(
                        "min-w-0",
                        column.highlighted && "rounded-lg bg-muted/45 p-2"
                      )}
                    >
                      <p
                        className={cn(
                          "px-3 pt-2 pb-1 text-sm text-muted-foreground",
                          !column.title && "invisible"
                        )}
                      >
                        {column.title || solutionLabelMap[locale].trades}
                      </p>
                      {column.links.map((resourceLink) => {
                        const LinkIcon = resourceLink.icon

                        return (
                          <NavigationMenuLink
                            key={resourceLink.label}
                            href={localizeHref(locale, resourceLink.href)}
                            target={resourceLink.external ? "_blank" : undefined}
                            rel={resourceLink.external ? "noopener noreferrer" : undefined}
                            closeOnClick
                            data-ph-capture-attribute-section="navbar"
                            data-ph-capture-attribute-action="navigate"
                            data-ph-capture-attribute-destination={resourceLink.href}
                            data-ph-capture-attribute-label={resourceLink.label}
                            className="group/link min-w-0 justify-between gap-4"
                          >
                            <span className="flex min-w-0 items-start gap-2.5">
                              {LinkIcon && (
                                <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground transition-colors group-hover/link:text-foreground">
                                  <LinkIcon
                                    className="size-3.5"
                                    aria-hidden="true"
                                    strokeWidth={2}
                                  />
                                </span>
                              )}
                              <span className="min-w-0">
                                {resourceLink.label}
                                {resourceLink.description && (
                                  <span className="mt-0.5 block text-[0.8125rem] leading-snug font-normal text-muted-foreground">
                                    {resourceLink.description}
                                  </span>
                                )}
                              </span>
                            </span>
                            {resourceLink.external && (
                              <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
                            )}
                          </NavigationMenuLink>
                        )
                      })}
                    </div>
                  ))}
                  {link.footer && (
                    <>
                      <Separator className="col-span-full" />
                      <NavigationMenuLink
                        href={localizeHref(locale, link.footer.href)}
                        closeOnClick
                        data-ph-capture-attribute-section="navbar"
                        data-ph-capture-attribute-action="navigate"
                        data-ph-capture-attribute-destination={link.footer.href}
                        data-ph-capture-attribute-label={link.footer.label}
                        className="col-span-full gap-1.5 font-medium"
                      >
                        {link.footer.label}
                        <ArrowRight className="size-3.5" aria-hidden="true" />
                      </NavigationMenuLink>
                    </>
                  )}
                </NavigationMenuContent>
              </>
            ) : (
              <NavigationMenuLink
                href={localizeHref(locale, link.href)}
                data-ph-capture-attribute-section="navbar"
                data-ph-capture-attribute-action="navigate"
                data-ph-capture-attribute-destination={link.href}
                data-ph-capture-attribute-label={link.label}
                className={navigationMenuTriggerStyle()}
              >
                {link.label}
              </NavigationMenuLink>
            )}
          </NavigationMenuItem>
        ))}
      </NavigationMenuList>
    </NavigationMenu>
  )
}

export function NavbarMobileMenu({ locale }: { locale: Locale }) {
  const [open, setOpen] = useState(false)
  const mobileMenuId = "site-mobile-menu"
  const copy = navbarLabels[locale]

  return (
    <details
      className="group/mobile-menu lg:hidden"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary
        className="inline-flex size-9 cursor-pointer list-none items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden"
        aria-controls={mobileMenuId}
        aria-label={copy.navigationMenu}
      >
        <Menu
          className="size-5 group-open/mobile-menu:hidden"
          aria-hidden="true"
        />
        <X
          className="hidden size-5 group-open/mobile-menu:block"
          aria-hidden="true"
        />
      </summary>

      <div
        id={mobileMenuId}
        className="mobile-menu-sheet fixed inset-x-0 top-16 max-h-[calc(100svh-4rem)] overflow-y-auto border-t border-border/60 bg-background shadow-sm"
      >
        {open && (
          <nav className="flex flex-col gap-1 px-6 py-4" aria-label={copy.mobileNavigation}>
            {navLinks(locale).map((link) =>
              link.type === "group" ? (
                <details key={link.label} className="disclosure group/mobile-submenu py-1">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-md px-3 py-2.5 text-sm font-medium text-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground focus-visible:outline-none [&::-webkit-details-marker]:hidden">
                    <span>{link.label}</span>
                    <ChevronDown
                      className="size-4 shrink-0 transition-transform duration-200 ease-(--ease-out) group-open/mobile-submenu:rotate-180"
                      aria-hidden="true"
                    />
                  </summary>
                  <div className="mt-1 flex flex-col gap-2 pl-3">
                    {link.columns.map((column, columnIndex) => (
                      <div
                        key={`${column.title || "column"}-${columnIndex}`}
                        className={cn(
                          "flex flex-col gap-1",
                          column.highlighted && "rounded-lg bg-muted/45 p-2"
                        )}
                      >
                        <p
                          className={cn(
                            "px-3 pt-2 text-xs font-medium text-muted-foreground",
                            !column.title && "invisible"
                          )}
                        >
                          {column.title || solutionLabelMap[locale].trades}
                        </p>
                        {column.links.map((resourceLink) => {
                          const LinkIcon = resourceLink.icon

                          return (
                            <a
                              key={resourceLink.label}
                              href={localizeHref(locale, resourceLink.href)}
                              target={resourceLink.external ? "_blank" : undefined}
                              rel={resourceLink.external ? "noopener noreferrer" : undefined}
                              data-ph-capture-attribute-section="mobile_navbar"
                              data-ph-capture-attribute-action="navigate"
                              data-ph-capture-attribute-destination={resourceLink.href}
                              data-ph-capture-attribute-label={resourceLink.label}
                              className="group/link flex min-w-0 items-center justify-between gap-4 rounded-md px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground focus-visible:outline-none"
                            >
                              <span className="flex min-w-0 items-start gap-2.5">
                                {LinkIcon && (
                                  <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground transition-colors group-hover/link:text-foreground">
                                    <LinkIcon
                                      className="size-3.5"
                                      aria-hidden="true"
                                      strokeWidth={2}
                                    />
                                  </span>
                                )}
                                <span className="min-w-0">{resourceLink.label}</span>
                              </span>
                              {resourceLink.external && (
                                <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
                              )}
                            </a>
                          )
                        })}
                      </div>
                    ))}
                    {link.footer && (
                      <a
                        href={localizeHref(locale, link.footer.href)}
                        data-ph-capture-attribute-section="mobile_navbar"
                        data-ph-capture-attribute-action="navigate"
                        data-ph-capture-attribute-destination={link.footer.href}
                        data-ph-capture-attribute-label={link.footer.label}
                        className="flex items-center gap-1.5 rounded-md px-3 py-2.5 text-sm font-medium text-foreground hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                      >
                        {link.footer.label}
                        <ArrowRight className="size-3.5" aria-hidden="true" />
                      </a>
                    )}
                  </div>
                </details>
              ) : (
                <a
                  key={link.label}
                  href={localizeHref(locale, link.href)}
                  data-ph-capture-attribute-section="mobile_navbar"
                  data-ph-capture-attribute-action="navigate"
                  data-ph-capture-attribute-destination={link.href}
                  data-ph-capture-attribute-label={link.label}
                  className="rounded-md px-3 py-2.5 text-sm font-medium text-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground focus-visible:outline-none"
                >
                  {link.label}
                </a>
              )
            )}
          </nav>
        )}
        <div className="flex flex-col gap-2 px-6 pt-2 pb-4">
          <a
            href="https://github.com/lobbystack/lobbystack"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            data-ph-capture-attribute-section="mobile_navbar"
            data-ph-capture-attribute-action="view_github"
            data-ph-capture-attribute-destination="https://github.com/lobbystack/lobbystack"
          >
            <GithubIcon className="size-4" />
            GitHub
          </a>
          <NavbarAuthLinks locale={locale} copy={copy} placement="mobile_navbar" />
        </div>
      </div>
    </details>
  )
}
