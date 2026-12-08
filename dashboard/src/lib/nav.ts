import type { IconName } from "./icons";

export type NavItem = {
  id: string;
  label: string;
  href: string;
  icon: IconName;
  /** Short line for Home and the command menu. */
  blurb: string;
  /** Shown only to a person `/api/auth/me` reports as `operator: true`; the server enforces it too. */
  operatorOnly?: boolean;
};

export type NavGroup = { label: string; items: NavItem[] };

/** The information architecture: Work (what people come to do) and Platform (what runs underneath). */
export const NAV_GROUPS: NavGroup[] = [
  {
    label: "Work",
    items: [
      {
        id: "chat",
        label: "Chat",
        href: "/chat",
        icon: "chat",
        blurb: "Stream a reply with tools, files and memory across any provider.",
      },
      {
        id: "agents",
        label: "Agents",
        href: "/agents",
        icon: "agents",
        blurb: "Save a system prompt, model, tools and MCP servers as a runnable agent.",
      },
      {
        id: "decide",
        label: "Decide",
        href: "/decide",
        icon: "decide",
        blurb: "One state, typed questions, calibrated answers in a single pass.",
      },
      {
        id: "voice",
        label: "Voice",
        href: "/voice",
        icon: "voice",
        blurb: "Live captions, file transcription, dictionary correction and speech.",
      },
      {
        id: "knowledge",
        label: "Knowledge",
        href: "/knowledge",
        icon: "knowledge",
        blurb: "Collections of your documents, chunked and searchable from chat and agents.",
      },
      {
        id: "media",
        label: "Media",
        href: "/media",
        icon: "media",
        blurb: "Image, video, music and avatar generation with job status.",
      },
      {
        id: "workflows",
        label: "Workflows",
        href: "/workflows",
        icon: "workflows",
        blurb: "Ensemble, judge, fallback and consensus runs across models.",
      },
      {
        id: "evaluate",
        label: "Evaluate",
        href: "/evaluate",
        icon: "evaluate",
        blurb: "Score a response with RAGAS scorers and presets.",
      },
    ],
  },
  {
    label: "Platform",
    items: [
      {
        id: "tools",
        label: "Tools & MCP",
        href: "/tools",
        icon: "tools",
        blurb: "Tools the models can call, and the MCP servers that provide them.",
      },
      {
        id: "skills",
        label: "Skills",
        href: "/skills",
        icon: "skills",
        blurb: "Reusable instructions the models can search and load, ready for chat and agents.",
      },
      {
        id: "memory",
        label: "Memory",
        href: "/memory",
        icon: "memory",
        blurb: "Conversation sessions: inspect, export, clear.",
      },
      {
        id: "usage",
        label: "Usage",
        href: "/usage",
        icon: "usage",
        blurb: "Your cost and tokens per provider and model.",
      },
      {
        id: "settings",
        label: "Settings",
        href: "/settings",
        icon: "settings",
        blurb: "Your keys, signed-in apps, theme and budget.",
      },
      {
        id: "analytics",
        label: "Analytics",
        href: "/analytics",
        icon: "analytics",
        blurb: "Operators: who uses the server, errors, voice latency and STT quality, over time.",
        operatorOnly: true,
      },
      {
        id: "admin",
        label: "Admin",
        href: "/admin",
        icon: "shield",
        blurb: "Operators: every user's activity, apps, usage, budget and status.",
        operatorOnly: true,
      },
      {
        id: "server",
        label: "Voice server",
        href: "/server",
        icon: "server",
        blurb:
          "Operators: what the live STT and voice server runs for everyone — writer, engines, evals, budget.",
        operatorOnly: true,
      },
    ],
  },
];

/** The groups as one person sees them: operator-only items are dropped for everyone else. */
export function navGroupsFor(operator: boolean): NavGroup[] {
  return NAV_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((item) => operator || !item.operatorOnly),
  })).filter((g) => g.items.length > 0);
}

export const HOME: NavItem = {
  id: "home",
  label: "Home",
  href: "/",
  icon: "home",
  blurb: "What is running, what it cost today, and where to start.",
};

export const ALL_NAV: NavItem[] = [HOME, ...NAV_GROUPS.flatMap((g) => g.items)];

export function navItemFor(pathname: string): NavItem {
  if (pathname === "/") return HOME;
  return ALL_NAV.find((item) => item.href !== "/" && pathname.startsWith(item.href)) ?? HOME;
}
