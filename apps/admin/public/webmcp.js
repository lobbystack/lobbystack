;(function registerLobbyStackWebMcp() {
  const modelContext = navigator.modelContext

  if (!modelContext) {
    return
  }

  const siteUrl = "https://lobbystack.com"
  const urls = {
    home: `${siteUrl}/`,
    features: `${siteUrl}/features/`,
    pricing: `${siteUrl}/pricing/`,
    featuresMarkdown: `${siteUrl}/features.md`,
    pricingMarkdown: `${siteUrl}/pricing.md`,
    mcpServer: `${siteUrl}/features/mcp/`,
    mcpServerMarkdown: `${siteUrl}/features/mcp.md`,
    docs: "https://docs.lobbystack.com/introduction",
    apiCatalog: `${siteUrl}/.well-known/api-catalog`,
    openApi: `${siteUrl}/openapi.json`,
    skills: `${siteUrl}/.well-known/agent-skills/index.json`,
    llms: `${siteUrl}/llms.txt`,
    github: "https://github.com/lobbystack/lobbystack",
  }

  const tools = [
    {
      name: "get-site-summary",
      description:
        "Return a concise overview of LobbyStack and the most useful public links for agents.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async () => ({
        name: "LobbyStack",
        description:
          "Open-source AI receptionist for answering calls, qualifying leads, booking appointments, and transferring urgent calls.",
        urls,
      }),
    },
    {
      name: "get-navigation-links",
      description:
        "Return public LobbyStack navigation links grouped by features, pricing, documentation, or legal pages.",
      inputSchema: {
        type: "object",
        properties: {
          section: {
            type: "string",
            enum: ["all", "features", "pricing", "docs", "legal"],
            description: "The link group to return.",
          },
        },
        required: ["section"],
        additionalProperties: false,
      },
      execute: async ({ section }) => {
        const groups = {
          features: [
            { label: "Features", url: urls.features },
            { label: "Features markdown", url: urls.featuresMarkdown },
            { label: "MCP server", url: urls.mcpServer },
            { label: "MCP server markdown", url: urls.mcpServerMarkdown },
          ],
          pricing: [
            { label: "Pricing", url: urls.pricing },
            { label: "Pricing markdown", url: urls.pricingMarkdown },
          ],
          docs: [
            { label: "Product docs", url: urls.docs },
            { label: "API catalog", url: urls.apiCatalog },
            { label: "OpenAPI", url: urls.openApi },
            { label: "Agent skills", url: urls.skills },
            { label: "LLM context", url: urls.llms },
            { label: "GitHub", url: urls.github },
          ],
          legal: [
            { label: "Privacy", url: `${siteUrl}/privacy/` },
            { label: "Terms", url: `${siteUrl}/terms/` },
          ],
        }

        if (section === "all") {
          return groups
        }

        return { [section]: groups[section] || [] }
      },
    },
    {
      name: "get-pricing",
      description:
        "Return public LobbyStack pricing plan names, starting prices, included limits, overage rates, and the pricing page URL.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async () => ({
        source: urls.pricing,
        markdown: urls.pricingMarkdown,
        usageExclusions: [
          "Spam calls do not count against included voice minutes or paid-plan overages.",
          "Calls under 10 seconds do not count against included voice minutes or paid-plan overages.",
        ],
        plans: [
          {
            name: "Free",
            priceUsdMonthly: 0,
            includedUsage: {
              voiceMinutes: 15,
              phoneNumbers: 0,
              knowledgeStorageMb: 1,
            },
            concurrentCalls: 2,
            description:
              "Free includes 15 browser test minutes, 50 website chats a month with a Powered by LobbyStack badge, and a 1 MB knowledge base, with no phone number, and takes 2 calls at once. Starter or Pro adds a dedicated phone number and a 14-day money-back guarantee.",
          },
          {
            name: "Starter",
            priceUsdMonthly: 30,
            priceUsdAnnual: 288,
            effectivePriceUsdMonthlyAnnual: 24,
            includedUsage: {
              phoneNumbers: 1,
              voiceMinutes: 150,
              transferAttempts: 20,
              alertSmsSegments: 50,
              knowledgeStorageMb: 5,
            },
            overageRatesUsd: {
              voiceMinute: 0.2,
              transferAttempt: 0.02,
              alertSmsSegment: 0.02,
            },
            concurrentCalls: 10,
            description:
              "Starter includes 1 phone number, 150 voice minutes, 20 transfer attempts, 50 alert SMS segments, and a 5 MB knowledge base, and takes 10 calls at once. Additional usage is pay-as-you-go.",
          },
          {
            name: "Pro",
            priceUsdMonthly: 100,
            priceUsdAnnual: 960,
            effectivePriceUsdMonthlyAnnual: 80,
            includedUsage: {
              phoneNumbers: 1,
              voiceMinutes: 500,
              transferAttempts: 100,
              alertSmsSegments: 200,
              knowledgeStorageMb: 20,
            },
            overageRatesUsd: {
              voiceMinute: 0.18,
              transferAttempt: 0.02,
              alertSmsSegment: 0.02,
            },
            concurrentCalls: null,
            description:
              "Pro includes 1 phone number, 500 voice minutes, 100 transfer attempts, 200 alert SMS segments, and a 20 MB knowledge base, with no limit on calls at once. Additional usage is pay-as-you-go.",
          },
          {
            name: "Enterprise",
            priceUsdMonthly: null,
            description:
              "Custom pricing for higher volume, multiple numbers, and self-hosting implementation support.",
          },
        ],
      }),
    },
    {
      name: "get-features",
      description:
        "Return key public LobbyStack features, including call answering, booking, workflows, transfers, dashboard, and reporting.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async () => ({
        source: urls.features,
        markdown: urls.featuresMarkdown,
        features: [
          "AI phone receptionist",
          "Appointment scheduling",
          "Plain-language workflows",
          "Business knowledge answers",
          "Lead qualification",
          "Human handoff and call transfers",
          "Booking confirmation and reminder texts",
          "Owner alerts by email and SMS",
          "Dashboard, call history, transcripts, summaries, contacts, and analytics",
          "Calls at once: 5 on Free, 10 on Starter, no limit on Pro",
          "Answers in the caller's language",
        ],
      }),
    },
    {
      name: "get-agent-discovery",
      description:
        "Return machine-readable discovery resources exposed by lobbystack.com.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async () => ({
        apiCatalog: urls.apiCatalog,
        openApi: urls.openApi,
        agentSkills: urls.skills,
        llms: urls.llms,
        featuresMarkdown: urls.featuresMarkdown,
        pricingMarkdown: urls.pricingMarkdown,
        mcpServerCard: `${siteUrl}/.well-known/mcp/server-card.json`,
      }),
    },
  ]

  try {
    if (typeof modelContext.provideContext === "function") {
      modelContext.provideContext({ tools })
      return
    }

    if (typeof modelContext.registerTool === "function") {
      const controller = new AbortController()

      for (const tool of tools) {
        modelContext.registerTool(tool, { signal: controller.signal })
      }

      window.addEventListener("pagehide", () => controller.abort(), {
        once: true,
      })
    }
  } catch (error) {
    console.warn("Unable to register LobbyStack WebMCP tools", error)
  }
})()
