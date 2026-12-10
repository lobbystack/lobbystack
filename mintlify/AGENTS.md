# LobbyStack Mintlify docs instructions

Use these instructions when you change the public LobbyStack Help Center.

## About this project

- This is the source for [docs.lobbystack.com](https://docs.lobbystack.com/).
- Pages are MDX files with YAML frontmatter.
- Configuration lives in `docs.json`.
- Run `mint dev` from this directory to preview locally.
- Run `pnpm broken-links` from this directory to check links and their heading anchors.

## Terminology

- Use "LobbyStack" for the product name.
- Use "Help Center" for customer-facing docs.
- Use "agent" for the AI that answers calls and messages. Use "AI agent" where a page needs to say what it is.
- Use "workspace" in navigation, settings labels, and badges, and "business" for the company itself, as in "business hours". See `GLOSSARY.md`.
- Keep "business" in pages about the partner console, and keep `receptionist` in API paths, fields, and commands. The partner console and the API still use those names.
- Use "dashboard" for the operator web app.

## Style preferences

- Use active voice and second person ("you")
- Keep sentences concise: one idea per sentence
- Use sentence case for headings
- Bold for UI elements: Click **Settings**
- Code formatting for file names, commands, paths, and code references
- Write customer-facing help first; save implementation detail for self-hosting and developer pages.

## Content boundaries

- Document customer setup, agent configuration, dashboard workflows, billing, integrations, and self-hosting.
- Do not publish internal architecture notes, ADRs, planning docs, or Linear tracking content here unless they are rewritten as public developer documentation.
