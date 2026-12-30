import type { ComponentType } from "react";
import {
  ArrowLeftRight,
  BookOpen,
  Bot,
  Building2,
  CalendarCheck,
  CalendarOff,
  CalendarRange,
  ChartLine,
  CircleCheck,
  CreditCard,
  CircleHelp,
  Gauge,
  Clock,
  FilePlus,
  Filter,
  Inbox,
  LayoutTemplate,
  Link2,
  ListChecks,
  MessagesSquare,
  MousePointerClick,
  Package,
  Percent,
  PhoneCall,
  PhoneForwarded,
  Plug,
  Plus,
  Projector,
  Quote,
  Split,
  Star,
  Tag,
  ToggleLeft,
  UserRound,
  UserRoundCheck,
  Users,
  type LucideIcon,
} from "lucide-react";
import type { PageIntroId } from "@lobbystack/shared";

import {
  AgentsIllustration,
  AnalyticsIllustration,
  AppointmentsIllustration,
  ChannelsIllustration,
  EmployeesIllustration,
  InboxIllustration,
  KnowledgeIllustration,
  PartnerDemosIllustration,
  PartnerPackagesIllustration,
  PartnerPaymentsIllustration,
  PartnerTemplatesIllustration,
  RulesIllustration,
  ServicesIllustration,
} from "./illustrations";

/** One line of a card, under `intros:pages.<page>.<key>`. */
export type PageIntroLine = { key: "what" | "shared" | "does" | "how"; icon: LucideIcon };

export type PageIntroContent = {
  /** The page's Help Center article, from the Help Center's root. */
  guide: `/${string}`;
  /** What the page is, what it does and how to use it, in three or four lines. */
  lines: readonly PageIntroLine[];
  Illustration: ComponentType;
  /**
   * A partner console page. Its readers are on the partner's team, so the
   * card links the Help Center even on the partner's own domain, where a
   * business's dashboard never does.
   */
  partnerConsole?: true;
};

const lines = (what: LucideIcon, does: LucideIcon, how: LucideIcon): PageIntroLine[] => [{ key: "what", icon: what }, { key: "does", icon: does }, { key: "how", icon: how }];

export const PAGE_INTROS: Record<PageIntroId, PageIntroContent> = {
  inbox: { guide: "/dashboard/inbox", lines: lines(Inbox, ListChecks, Filter), Illustration: InboxIllustration },
  appointments: { guide: "/dashboard/appointments", lines: lines(CalendarCheck, MousePointerClick, CalendarOff), Illustration: AppointmentsIllustration },
  agents: {
    guide: "/agent/manage-agents",
    lines: [{ key: "what", icon: Bot }, { key: "shared", icon: Building2 }, { key: "does", icon: Star }, { key: "how", icon: PhoneCall }],
    Illustration: AgentsIllustration,
  },
  rules: { guide: "/agent/rules", lines: lines(Split, Quote, MessagesSquare), Illustration: RulesIllustration },
  channels: { guide: "/agent/channels", lines: lines(Plug, Bot, ArrowLeftRight), Illustration: ChannelsIllustration },
  knowledge: { guide: "/settings/knowledge", lines: lines(BookOpen, CircleHelp, Plus), Illustration: KnowledgeIllustration },
  agent_knowledge: { guide: "/settings/knowledge", lines: lines(FilePlus, ToggleLeft, BookOpen), Illustration: KnowledgeIllustration },
  services: { guide: "/settings/services", lines: lines(Tag, Clock, Plus), Illustration: ServicesIllustration },
  employees: { guide: "/settings/employees", lines: lines(Users, UserRound, PhoneForwarded), Illustration: EmployeesIllustration },
  analytics: { guide: "/dashboard/analytics", lines: lines(Gauge, ChartLine, CalendarRange), Illustration: AnalyticsIllustration },
  partner_packages: { guide: "/white-label/packages", lines: lines(Package, CreditCard, Building2), Illustration: PartnerPackagesIllustration, partnerConsole: true },
  partner_demos: { guide: "/white-label/demos", lines: lines(Projector, Link2, UserRoundCheck), Illustration: PartnerDemosIllustration, partnerConsole: true },
  partner_templates: { guide: "/white-label/templates", lines: lines(LayoutTemplate, Building2, Plus), Illustration: PartnerTemplatesIllustration, partnerConsole: true },
  partner_payments: { guide: "/white-label/packages", lines: lines(CreditCard, Percent, CircleCheck), Illustration: PartnerPaymentsIllustration, partnerConsole: true },
};
