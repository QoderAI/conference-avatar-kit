[English](./README.md) | [简体中文](./README.zh-CN.md)

# Conference Avatar Kit

An open-source, production-hardened interactive conference solution ([MIT License](./LICENSE)) built for 1,000+ attendee keynotes and company galas: **scan QR on mobile → generate AI pixel avatar → leap onto the 3-screen live main stage → mint 3D holographic share card → real-time director console & moderation**.

## Showcase

### 1. Three-Panel Live Main Stage (`/screen`)
> Left/right wing screens welcome new guests and launch them onto the center stage (up to 48 concurrent avatars), with smooth 2-minute indoor/outdoor scene rotation, keyboard meteor-shower easter eggs, and adaptive `7056×3192` / `4K` / `2K` / `1080P` layouts.

![Live 3-Panel Main Stage](./docs/images/screen-live.png)

### 2. 3D Holographic Share Card & Warm-up QR Portal (`/join` & `/qr`)
> Supports portraits, pets, and group photos; renders 0ms client-side vector QR codes with live attendee count sync.

| 3D Holographic Share Card | Warm-up QR Portal |
| :---: | :---: |
| <img src="./docs/images/holo-card.gif" alt="3D Holographic Share Card" width="320" /> | <img src="./docs/images/qr-portal.png" alt="Warm-up QR Portal" width="460" /> |

### 3. 4-Tab Director & Real-Time Theme Console (`/admin`)
> Zero rebuild required: update event name, badge, dual theme colors, scene labels, easter-egg keyword, and AI photo subject policy in real time across all connected screens and phones.

![Admin Event Configuration](./docs/images/admin-config.png)

---

## Key Features

- **Config-First Rebranding**: Customize branding, palette, scenes, and AI subject policy (`any` for people/pets/groups or `single_person`) via [`event.config.json`](./event.config.json) or `/admin` without touching engine code.
- **Dual Deployment Targets**:
  - **Qoder Site (Serverless)**: Static site + Edge Function + managed PostgreSQL + Object Storage + Qoder Cloud Agents (QCA).
  - **Docker / ECS (High Concurrency)**: Node.js + PostgreSQL + local disk storage (`ecs/` + `compose.yaml`) for 1,000+ concurrent attendees.
- **Battle-Tested Guardrails** (`docs/ADR/`):
  - **ADR-001**: Share-card QR codes link to the official event website only — never `/join` — protecting live AI compute from off-site viral traffic.
  - **ADR-002**: Per-slot sharded actor state + batch write coalescing + singleflight read caching (eliminates global row lock contention).
  - **ADR-003**: Legacy in-app WebView compatibility (WeChat/Alipay/DingTalk/HarmonyOS) via `timeoutSignal()` and magic-byte image detection.
  - **ADR-004**: Dependency-free 440px PNG8 compression + hot-sprite LRU cache + pre-stage moderation toggle.

---

## Quick Start with `qodercli` (3 Steps)

### Step 1: Install the Skill for `qodercli`

Choose either native `qodercli skills install` or `npx skills add -a qoder` (no manual symlinks required):

```bash
# Option A: Native qodercli installer (installs into ./.qoder/skills/)
qodercli skills install https://code.alibaba-inc.com/huzhening.hzn/conference-avatar-kit.git \
  --path skills/conference-avatar-game -s workspace --consent

# Option B: npx skills CLI targeting Qoder directly (installs into ./.qoder/skills/)
npx skills add https://code.alibaba-inc.com/huzhening.hzn/conference-avatar-kit.git \
  --skill conference-avatar-game -a qoder -y
```

Launch `qodercli` in your workspace and run `/skills reload` (or start a new session) to load `conference-avatar-game`.

### Step 2: Generate & Preview Your Event in `qodercli`

Invoke the skill in `qodercli`:

```text
/conference-avatar-game
```

Confirm 4 quick items (or reply with defaults):
1. **Event name, badge & venue**
2. **Official website URL** for the share-card QR (`websiteUrl`, must not be `/join`)
3. **Photo subject policy** (`any` by default, or `single_person`)
4. **Target directory** (e.g. `./avatar-gala`)

`qodercli` scaffolds the project, runs `npm run build && npm run preflight`, and starts a zero-dependency local preview (`http://127.0.0.1:43921`, or `43922` if occupied):
- Mobile entry: `http://127.0.0.1:43921/join`
- 3-panel main stage: `http://127.0.0.1:43921/screen`
- Warm-up QR screen: `http://127.0.0.1:43921/qr`
- Admin console: `http://127.0.0.1:43921/admin` (default local passcode: `dev-local-admin-key-change-me-before-prod`)

### Step 3: Deploy to Qoder Site via `qodercli`

Once local preview looks good, invoke the Qoder Site skill inside `qodercli`:

```text
/sites:sites-build-agent-app Deploy this project to a brand-new Qoder Site
```

`qodercli` handles the full cloud deployment pipeline:
1. Rebuilds with a strong random `ADMIN_KEY` and verifies `npm test` (98/98 tests) + `preflight`;
2. Creates a new Qoder Site and provisions `database`, `functions`, `storage`, and `qoder` capabilities (auto-issuing `QODER_PAT` for Cloud Agents);
3. Applies `schema.sql` (`app.event_world`) before packaging `function/` (`CLOUD_AGENTS_ORIGIN=https://api.qoder.com`);
4. Publishes the site (`https://<your-site>.qoder.website`) and verifies live endpoints.

> Note: Newly created Qoder Sites default to `private` access. Adjust site audience within your account permissions or use Docker Compose below for open public events.

---

## Manual CLI & Self-Hosted Deployment (Docker / ECS)

### Local Theme Switching

Built-in themes:
- `themes/default-tech-summit/event.config.json` (`TECH SUMMIT · BUILD NEXT`)
- `themes/ai-innovation-summit/event.config.json` (`AI INNOVATION · AGENT ERA`)

```bash
EVENT_THEME=ai-innovation-summit npm run build
npm run preflight
npm run dev
```

### Docker Compose (Recommended for 500+ Attendees)

```bash
cp .env.example .env
# Edit .env with a strong ADMIN_KEY and your QODER_PAT
docker compose up -d --build
```

### Scripts Reference

| Script | Description |
| --- | --- |
| `npm run build` | Build `dist/` and `function/` from `event.config.json` (or `EVENT_THEME`) |
| `npm run dev` | Start zero-dependency local preview server |
| `npm run preflight` | Validate config, ADR guardrails, WebView compatibility, and asset sizes |
| `npm test` | Run all 98 unit & contract tests |
| `npm run check` | Verify build artifact syntax and entrypoints |
| `npm run pack:skill` | Sync template into `skills/conference-avatar-game/assets/template/` |
| `npm run install:skill` | Sync and install skill to `~/.agents/skills/conference-avatar-game` |
| `npm run loadtest` | Run concurrency load simulation |

## License

[MIT License](./LICENSE)
