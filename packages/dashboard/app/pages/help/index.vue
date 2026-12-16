<script setup lang="ts">
import { computed, ref } from 'vue';
import { useFeaturesStore, type FeatureKey } from '../../stores/features';

definePageMeta({ layout: 'default' });

const openPanels = ref<string[]>(['Getting Started']);
const featuresStore = useFeaturesStore();

interface HelpItem {
  q: string;
  a: string;
  feature?: FeatureKey;
}
interface HelpSection {
  title: string;
  icon: string;
  feature?: FeatureKey;
  content: HelpItem[];
}

const allSections: HelpSection[] = [
  {
    title: 'Getting Started',
    icon: 'mdi-rocket-launch',
    content: [
      {
        q: 'What is Claude HQ?',
        a: 'Claude HQ is a self-hosted platform for managing Claude Code AI sessions across multiple machines. It provides a web dashboard for monitoring, controlling, and orchestrating Claude Code agents — like Portainer for AI coding sessions.',
      },
      {
        q: 'How do I start my first session?',
        a: `1. Make sure the **Hub** is running (you're seeing this page, so it is)\n2. Start an **Agent** on a machine with Claude Code installed:\n   \`\`\`\n   scripts/install-agent.sh --hub-url ws://YOUR_HUB_IP:7700 --machine-id my-machine\n   \`\`\`\n3. The machine will appear on the **Overview** page\n4. Click **+ New Session**, select the machine, enter a prompt and working directory\n5. Watch the live terminal output in your browser`,
      },
      {
        q: 'How do I connect an agent on a remote machine?',
        a: `On the remote machine, run the installer with the hub address and a machine name:\n\`\`\`\nscripts/install-agent.sh --hub-url ws://YOUR_HUB_IP:7700 --machine-id my-remote-pc\n\`\`\`\nIf both machines are on the same **Tailscale** network, use the Tailscale IP (100.x.x.x).\n\nTo give the machine its own credentials, enrol it instead (see **Machines, versions & enrolment**).`,
      },
    ],
  },
  {
    title: 'Machines, versions & enrolment',
    icon: 'mdi-server',
    content: [
      {
        q: 'How do I enrol a machine?',
        a: 'Open the machine page and click **Enrol**. The dialog shows a one-time code and the install command. The code is shown only once, works once and expires after 10 minutes; **New code** makes another. On the machine, run:\n```\nscripts/install-agent.sh --hub-url wss://YOUR_HUB --machine-id my-machine --enroll\n```\nThe script asks for the code at a prompt, or reads `CHQ_ENROLL_CODE` from the environment. Never pass the code as an argument. The hub then issues that machine its own agent and hook tokens, and the script stores them in the agent env files. Enrolling a machine again rotates its tokens.',
      },
      {
        q: 'What are per-machine credentials?',
        a: 'An enrolled agent can only connect as its own machine, and its tokens can be revoked on the machine page without touching other machines. **Revoke** disconnects the agent until it is enrolled again. A machine without credentials still uses the shared token; the machine page says so.',
      },
      {
        q: 'What does "agent out of date" mean?',
        a: 'Each machine shows its agent version and build. The tag **agent out of date** appears when the agent speaks an older protocol than this hub, or the hub has flagged it at registration. Update by running `scripts/install-agent.sh` again on that machine; it upgrades in place and restarts the agent. A machine that has never registered shows version `unknown`, not out of date.',
      },
      {
        q: 'What happens to sessions when an agent reconnects?',
        a: 'Agents that announce the `resync` capability send a snapshot of their own sessions after connecting. The hub compares it with its records and closes hub-started sessions that ended while the link was down, so they do not stay stuck as running.',
      },
    ],
  },
  {
    title: 'Projects',
    icon: 'mdi-folder-outline',
    content: [
      {
        q: 'What is a project?',
        a: 'A project is a repository, identified by its git remote. Checkouts and worktrees of the same repository on every machine fold into one project. A folder that is not a git repository is a project on its own machine only. Agents find projects under their project root (usually `~/Projects`) and report them to the hub.',
      },
      {
        q: 'Which sessions belong to a project?',
        a: 'A session belongs to the project whose checkout contains the folder it runs in, on the same machine. Sessions started elsewhere (for example in your home folder) are in **No project**. Links update when sessions start or move and when agents report new checkouts.',
      },
      {
        q: 'How do I filter by project?',
        a: 'Use the **Project** select on **Sessions** (both tabs) and **Inbox**. Choose **No project** to see sessions outside any project. The choice is kept in the page address, so a filtered view can be bookmarked.',
      },
      {
        q: 'What is on the project home?',
        a: 'Open a project from **Projects** to see its checkouts on each machine, its live sessions and its history. **New session here** opens the new session dialog with the project chosen. **Resume last session** opens the most recent ended session with the resume confirmation, which states that every permission will be asked.',
      },
    ],
  },
  {
    title: 'Sessions',
    icon: 'mdi-console',
    content: [
      {
        q: 'How do I send input to a running session?',
        a: 'Open the session detail page and use the **input bar** at the bottom. Type text and press Enter. Quick action buttons send common responses:\n- **Yes** sends `y\\n`\n- **No** sends `n\\n`\n- **Ctrl+C** sends the interrupt signal to stop the current operation',
      },
      {
        q: 'What do the session statuses mean?',
        a: '- **Queued** — waiting for a PTY slot on the machine\n- **Running** — Claude Code is actively working\n- **Completed** — exited successfully (exit code 0)\n- **Failed** — exited with an error (non-zero exit code)\n- **Cancelled** — terminated by user or system',
      },
      {
        q: 'What is the Session Grid?',
        a: 'Navigate to **Sessions > Grid View** to see multiple live sessions in a 2x2 or 1x4 layout. Each cell shows a mini terminal view. Click any cell to expand to the full session detail.',
      },
    ],
  },
  {
    title: 'Jobs & Repositories',
    icon: 'mdi-briefcase-outline',
    content: [
      {
        q: 'What is a Job vs a Session?',
        feature: 'jobs',
        a: 'A **Session** is a single Claude Code PTY process. A **Job** is a higher-level unit of work that encompasses the full lifecycle:\n1. Clone/update repository\n2. Create feature branch\n3. Install dependencies\n4. Run Claude Code session\n5. Commit changes\n6. Create PR\n\nJobs automate the entire workflow from "I want this done" to "PR is ready for review."',
      },
      {
        q: 'How do I register a repository?',
        feature: 'github',
        a: 'Go to **Repos** and click **+ Add Repo**. Paste a GitHub URL (HTTPS or SSH) and Claude HQ will auto-detect the name and owner. You can then configure:\n- Default package manager\n- Setup commands (`pnpm install`)\n- Pre-flight checks (`pnpm test`)\n- Preferred machine',
      },
      {
        q: 'How do batch jobs work?',
        feature: 'jobs',
        a: 'Use `POST /api/jobs/batch` to run the same prompt against multiple repositories. The Hub creates individual jobs for each repo and tracks them together. Useful for:\n- Dependency updates across all repos\n- Security patches\n- Documentation generation\n- Linting rule changes',
      },
    ],
  },
  {
    title: 'Approvals & Security',
    icon: 'mdi-shield-check',
    content: [
      {
        q: 'How does the approval system work?',
        a: 'When Claude Code needs to use a tool (edit a file, run a command), Claude HQ\'s **policy engine** evaluates it:\n\n1. **Auto-approve** — read-only operations, safe bash commands, code file edits\n2. **Auto-deny** — dangerous patterns (`rm -rf /`, `sudo`, `curl | bash`)\n3. **Require approval** — everything else waits for human decision\n\nPending approvals appear in the **Approvals** page with risk badges (low/medium/high/critical).',
      },
      {
        q: 'How do I customize approval policies?',
        a: 'Go to **Settings > Approval Policies**. You can:\n- View the 6 default rules\n- Delete rules you don\'t want\n- Create new rules via `POST /api/approval-policies`\n\nRules are evaluated in **priority order** (lowest number first). First match wins.',
      },
      {
        q: 'What happens when an approval times out?',
        a: 'By default, pending approvals **auto-deny after 5 minutes**. This is the safe default — no unattended session can execute risky operations. You can configure timeout per session or per policy rule.',
      },
      {
        q: 'Is --dangerously-skip-permissions enabled by default?',
        a: '**No.** The default agent config has empty flags (`[]`). You must explicitly set `"defaultFlags": ["--dangerously-skip-permissions"]` in your agent config if you want to bypass all permission checks. This is intentional — safety by default.',
      },
    ],
  },
  {
    title: 'Sign-ins & Security Settings',
    icon: 'mdi-account-lock',
    content: [
      {
        q: 'Where do I see who is signed in?',
        a: 'Go to **Settings > Security**. **Your sign-ins** lists every active dashboard sign-in with its device, IP address, when it started, when it was last seen and when it expires. Your current device is marked **this device**. **Revoke** ends another sign-in at once and closes its live connection.',
      },
      {
        q: 'How do I log out everywhere?',
        a: 'On **Settings > Security** use **Log out** (this device), **Log out other devices**, or **Log out everywhere**. Each asks for confirmation. Everywhere also signs you out of this device.',
      },
      {
        q: 'What is the shared machine token switch?',
        a: 'Machines that are not enrolled connect with the shared agent token. **Settings > Security > Shared machine token** shows whether the hub still accepts it and lists the machines seen using it in the last 7 days. Once every machine is enrolled, **Turn off shared token** refuses it. Turn it back on if a machine needs to connect before it is enrolled.',
      },
    ],
  },
  {
    title: 'Stored Conversations & Search',
    icon: 'mdi-text-search',
    content: [
      {
        q: 'What conversation text does Claude HQ store?',
        a: 'The hub pulls the transcript of past Claude Code sessions from enrolled agents and keeps the messages: your prompts, Claude\'s replies, tool calls with short summaries and results. Large tool inputs and results are shortened and marked truncated. The conversation view on a session page reads this stored copy and pages forward through it; tool calls are collapsed and open to show their detail.',
      },
      {
        q: 'What is scrubbed before it is stored?',
        a: 'The agent scrubs secrets (API keys, tokens, credentials) from every string before it leaves the machine, and the hub scrubs again when it serves a message. Scrubbing matches known patterns, so it is a safety net and not a guarantee. Do not paste secrets into prompts.',
      },
      {
        q: 'How much is kept?',
        a: 'Stored content is capped per session (8 MB by default) and in total (2048 MB by default). Sessions over the per-session cap are pruned first, then the oldest sessions go until the total fits. A pruned session keeps its summary but its text is no longer searchable. The caps are the hub settings `historyContentMaxPerSessionMb` and `historyContentMaxMb`.',
      },
      {
        q: 'How do I search conversations?',
        a: 'Three places:\n- **Sessions > History**: set **Search in** to **Conversation text**, then type words from the conversation\n- **Project home**: use **Search conversations** to search only that project\n- **Command bar**: start the query with `?`, for example `?migration error`\n\nResults show the matching snippet. Searches use at most 8 words and 200 characters, and return up to 500 matches over 10 pages (**More results** loads the next page).',
      },
      {
        q: 'How do I forget a conversation?',
        a: 'Forgetting deletes the stored text of one session and removes it from search. The session record, its summary and its cost stay. It is recorded in the audit log, and the session is marked pruned so it is not pulled again. Use Forget in the Conversation panel of the session (it asks first), or call `DELETE /api/sessions/:id/messages`.',
      },
    ],
  },
  {
    title: 'GitHub Integration',
    feature: 'github',
    icon: 'mdi-github',
    content: [
      {
        q: 'How do I connect to GitHub?',
        a: 'Go to **Settings > GitHub**. Two options:\n\n**GitHub App (Recommended):**\n1. Click "Create GitHub App"\n2. GitHub creates the app via the manifest flow\n3. Install it on your repos\n4. Done — tokens rotate automatically\n\n**Personal Access Token:**\n1. Create a fine-grained PAT on GitHub\n2. Grant: Contents (write), Pull Requests (write), Issues (write)\n3. Paste in the dashboard\n\nNote: PATs don\'t support webhooks or the Checks API.',
      },
      {
        feature: 'jobs',
        q: 'How are PRs created?',
        a: 'When a job completes, Claude HQ can auto-create a PR if `autoPr: true` was set. The PR body includes:\n- The original prompt\n- Diff summary (files changed, lines added/removed)\n- Cost and duration\n- Link back to the session recording\n\nYou can also manually trigger PR creation from the job detail page.',
      },
    ],
  },
  {
    title: 'Queue & Scheduling',
    icon: 'mdi-clock-outline',
    content: [
      {
        q: 'How does the task queue work?',
        feature: 'queue',
        a: 'Each machine has its own queue. When all PTY slots are full, new tasks are added to the queue. When a session completes, the next queued task auto-starts.\n\nOn the **Queue** page you can:\n- Add tasks with prompt + working directory\n- Reorder tasks (up/down buttons)\n- Remove tasks\n- View queue depth per machine',
      },
      {
        q: 'How do scheduled tasks work?',
        feature: 'scheduler',
        a: 'Go to **Scheduled Tasks** and create a task with a cron expression:\n- `0 * * * *` — every hour\n- `0 9 * * 1-5` — 9am weekdays\n- `*/30 * * * *` — every 30 minutes\n\nConcurrency policy options:\n- **Forbid** — skip if a previous run is still active\n- **Allow** — run concurrently\n- **Replace** — cancel the previous run',
      },
    ],
  },
  {
    title: 'Costs & Budget',
    feature: 'costs',
    icon: 'mdi-currency-usd',
    content: [
      {
        q: 'How is cost tracked?',
        a: 'Cost comes from two sources and the Costs page keeps them apart:\n- **From transcript** — read from a session\'s transcript when history is ingested. It is dated by the session\'s last activity, and history imported later never counts as live spend\n- **Live** — reported while Claude Code runs, through OpenTelemetry. The agent turns telemetry on for Claude Code and sends it to the hub with the hook token; the token is never written to Claude settings\n\nToday, week and month totals show Live and From transcript side by side and are counted by when the spend happened.',
      },
      {
        q: 'Is there a cost by project?',
        a: 'Yes. **Cost by Project** on the **Costs** page groups spend by project, again split into Live and From transcript. Sessions outside any project are grouped on their own.',
      },
      {
        q: 'How do budgets work?',
        a: 'Configure budgets via `PUT /api/costs/budget`:\n- **Per-session max** — kills session if cost exceeds limit\n- **Per-machine daily** — stops scheduling on that machine\n- **Global daily** — stops all new sessions\n\nBudgets and hard stops count **live spend only**. Transcript cost imported from history never trips a budget. Alerts fire at 50%, 75%, 90%, and 100% thresholds.',
      },
    ],
  },
  {
    title: 'Notifications',
    icon: 'mdi-bell',
    content: [
      {
        q: 'How do I set up notifications?',
        a: 'Claude HQ sends webhook notifications for:\n- Session completed\n- Session failed\n- Session stalled (no output for 5 min)\n- Queue empty\n- Agent offline\n- Input needed\n\nConfigure webhooks via the API:\n```\nPUT /api/notifications/config\n{\n  "webhooks": [{\n    "url": "https://discord.com/api/webhooks/...",\n    "format": "discord"\n  }],\n  "events": ["session_completed", "session_failed"],\n  "enabled": true\n}\n```\n\nSupported formats: `json`, `discord` (embeds), `slack` (Block Kit).',
      },
      {
        q: 'Where is the notification bell?',
        a: 'The bell icon in the top-right of the app bar shows real-time notifications from the Hub via WebSocket. Click it to see the notification feed. Unread count shows as a badge.',
      },
    ],
  },
  {
    title: 'Deployment & Operations',
    icon: 'mdi-docker',
    content: [
      {
        q: 'How do I deploy with Docker?',
        a: '```bash\ncp .env.example .env\n# Edit .env with your settings\ndocker compose build\ndocker compose up -d\n```\n\nThe Hub serves the dashboard on port 7700. Data persists in `./data/db/` and `./data/recordings/`.',
      },
      {
        q: 'How do I back up the database?',
        a: '```bash\nmake backup\n# Or manually:\ndocker compose exec hub sqlite3 /app/data/db/chq.db ".backup /app/data/db/backup.db"\n```\n\nSQLite with WAL mode supports backup while the Hub is running.',
      },
      {
        q: 'How do I update?',
        a: '```bash\ngit pull\ndocker compose build --pull\ndocker compose up -d\n```\n\nMigrations run automatically on startup.',
      },
      {
        q: 'What about Tailscale?',
        a: 'Tailscale provides a zero-config mesh VPN. All machines on your tailnet can reach each other directly.\n\n- Install Tailscale on each machine\n- Agents connect to the Hub using its Tailscale IP\n- No port forwarding or firewall rules needed\n- Traffic is encrypted via WireGuard\n\nFor the Hub in Docker, run Tailscale on the host or use the sidecar container pattern (see docker-compose.yml).',
      },
    ],
  },
];

const sections = computed(() =>
  allSections
    .filter((section) => !section.feature || featuresStore.isEnabled(section.feature))
    .map((section) => ({
      ...section,
      content: section.content.filter((item) => !item.feature || featuresStore.isEnabled(item.feature)),
    }))
    .filter((section) => section.content.length > 0),
);
</script>

<template>
  <div>
    <div class="d-flex align-center ga-3 mb-6">
      <v-icon size="large" color="primary">mdi-help-circle</v-icon>
      <div>
        <h1 class="text-h4 font-weight-bold">Help Guide</h1>
        <p class="text-body-2 text-medium-emphasis mb-0">
          Everything you need to know about Claude HQ
        </p>
      </div>
    </div>

    <v-expansion-panels v-model="openPanels" multiple variant="accordion">
      <v-expansion-panel v-for="section in sections" :key="section.title" :value="section.title">
        <v-expansion-panel-title>
          <div class="d-flex align-center ga-3">
            <v-icon :icon="section.icon" color="primary" />
            <span class="text-h6">{{ section.title }}</span>
          </div>
        </v-expansion-panel-title>
        <v-expansion-panel-text>
          <v-card
            v-for="(item, j) in section.content"
            :key="j"
            variant="flat"
            class="mb-3"
          >
            <v-card-item>
              <v-card-title class="text-subtitle-1 font-weight-bold">
                {{ item.q }}
              </v-card-title>
            </v-card-item>
            <v-card-text>
              <!-- eslint-disable-next-line vue/no-v-html -->
              <div class="help-content" v-html="renderMarkdown(item.a)" />
            </v-card-text>
          </v-card>
        </v-expansion-panel-text>
      </v-expansion-panel>
    </v-expansion-panels>

    <v-card class="mt-6 pa-4" variant="tonal" color="primary">
      <div class="d-flex align-center ga-3">
        <v-icon>mdi-api</v-icon>
        <div>
          <div class="font-weight-bold">API Reference</div>
          <div class="text-body-2">
            The Hub exposes a full REST API. Check
            <code>GET /health</code> to verify the Hub is running, then explore
            endpoints at <code>/api/sessions</code>, <code>/api/machines</code>, etc.
          </div>
        </div>
      </div>
    </v-card>

    <v-card class="mt-3 pa-4" variant="tonal" color="secondary">
      <div class="d-flex align-center ga-3">
        <v-icon>mdi-github</v-icon>
        <div>
          <div class="font-weight-bold">Source Code & Issues</div>
          <div class="text-body-2">
            Report bugs and request features at
            <a href="https://github.com/lasswellt/claudeHQ" target="_blank" class="text-secondary">
              github.com/lasswellt/claudeHQ
            </a>
          </div>
        </div>
      </div>
    </v-card>
  </div>
</template>

<script lang="ts">
// Simple markdown-to-HTML for FAQ answers
function renderMarkdown(text: string): string {
  return text
    // Code blocks
    .replace(/```(\w*)\n([\s\S]*?)```/g, '<pre class="bg-surface-variant pa-3 rounded my-2 overflow-x-auto"><code>$2</code></pre>')
    // Inline code
    .replace(/`([^`]+)`/g, '<code class="bg-surface-variant px-1 rounded">$1</code>')
    // Bold
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    // Numbered lists
    .replace(/^(\d+)\.\s+(.+)$/gm, '<div class="ml-4">$1. $2</div>')
    // Bullet lists
    .replace(/^-\s+(.+)$/gm, '<div class="ml-4">&bull; $1</div>')
    // Line breaks
    .replace(/\n\n/g, '<br><br>')
    .replace(/\n/g, '<br>');
}
</script>

<style scoped>
.help-content :deep(pre) {
  font-size: 0.85rem;
  line-height: 1.5;
}
.help-content :deep(code) {
  font-family: 'Menlo', 'Monaco', 'Courier New', monospace;
  font-size: 0.85em;
}
</style>
