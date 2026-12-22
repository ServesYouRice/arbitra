# What leaves your machine

arbitra has no server, account or telemetry of its own. It runs on your computer, serves its app on
`127.0.0.1` only, and keeps every run in a `.runs` folder on your computer. What leaves the machine is what the model
vendors you choose are sent, through their own CLI or API. This page says what that is and how to narrow it.
Checked against the code on October 24, 2026.

## What the models are sent

- **Source files, and more only when you tick it.** arbitra reads files with a source extension (TypeScript,
  JavaScript, Python, Go, Rust, Java, C and C++, C#, PHP, Ruby, Swift, Kotlin, shell scripts, SQL, HTML, CSS, Vue,
  Svelte, Astro and other languages), and web app manifests (`.webmanifest`). Unless you ask, it reads no Markdown,
  JSON, YAML, images or other data. Under What to read in New run (`scope.alsoRead` in a lineup file) you can also
  tick **configuration** (YAML, JSON, TOML, `.conf`, Dockerfiles, systemd units and `.example` templates) and
  **documentation** (Markdown and the like). Lock files are never read, and an environment file only as a template
  (`.env.example`): a filled `.env` is never read, whether Git tracks it or not. The lists are `SCANNED_EXTENSIONS`
  and `fileKind` in `packages/runtime/src/repository.ts`.
- **The project's instructions for coding agents, when sent.** With "Send the project's instructions for coding
  agents" ticked under What to read (Just go ticks it; `scope.agentInstructions` in a lineup file), each finder is
  also sent the project's `AGENTS.md` and `CLAUDE.md` (from any folder), `.cursorrules` and Copilot's instruction
  files, names matched in any case, up to 16 KB nearest the root first, secrets masked. They are context, not
  audited (`packages/runtime/src/agent-instructions.ts`).
- **Only files Git tracks or would track.** In a Git project, anything your `.gitignore` covers is left out, and so
  are `node_modules`, build output, coverage and folders whose names start with a dot (except `.github`, and with
  configuration ticked `.claude`, `.circleci`, `.devcontainer`, `.forgejo`, `.gitea`, `.githooks`, `.gitlab` and
  `.husky`; never `.claude/settings.local.json`, which is one person's). A folder
  that is not a Git project but holds several (say a handbook and the deployment repository it describes) is read the
  same way: each project inside it leaves out what its own `.gitignore` covers. Files outside every Git project are all
  read. When Git cannot list a project's files, arbitra reads nothing and says so; only "Read ignored files too"
  (`scope.plainFolder`) reads such a project without Git's ignore list. A diff follows the same rules.
- **Files you leave out are never sent.** The check before a run still reads them on this computer, to count their lines
  and spot generated ones; nothing of them is saved. Start sends only the files the check showed: if others have
  appeared since, New run shows them first.
- **Secrets masked first.** Every message to a model passes the secret masker: AWS access keys, `sk-` API keys,
  GitHub tokens, bearer tokens, values assigned to secret-named fields such as `DB_PASSWORD` or `clientSecret`, and
  private keys (masked across the whole file; one whose END line is missing, every line below it that reads as key text). Saved results are masked the same way. Masking is pattern based: a
  password inside a connection string, or a secret in an unusual shape, can still get through, so keep secrets out
  of source files.
- **Each auditor sees the files of its share of the project**; the verifier sees the lines an issue cites and the
  question about it; the planner sees the confirmed issues and the files they cite.
- **The short summary sees issue records, not code.** The run helper's model (`helper.model` in Settings) is sent the
  records of at most three issues a finished Audit ranked first: title, description, severity, verdict, the reason
  the check gave, which models found it and up to five file and line places, masked and framed as untrusted. It is
  sent by itself only when this run's durable provider-attempt records establish that the model's vendor already
  received the project: a completed attempt or measured input tokens, with no release of its usage reservation.
  The attempt's endpoint ID must resolve in the run configuration to that vendor's official CLI route or the same
  API origin the helper uses; provider labels do not establish a destination. Local servers, gateways, unknown or
  unresolved endpoints never count. An output-limit error alone or a request refused locally proves no prior use.
  Unreadable records are skipped individually; no valid evidence means no automatic call. The authorised model is
  held through dispatch even if Settings changes meanwhile. Without that evidence, it is sent only when you
  click Write two sentences for each, which names the model first (`packages/runtime/src/short-summaries.ts`).

While a run waits more than about an hour for a Claude usage limit, the run helper asks Claude Code's cheapest model for
one word every hour, to see whether the limit reset early. Nothing of your project is in it. With "resume stopped runs"
off in Settings, it is not asked.

Finding the CLIs and their models sends nothing of your project: arbitra asks each CLI on this computer for its
version, whether it is signed in and which models it lists, with no prompt and no model call. A CLI may contact its
vendor with your login as it starts, as it does whenever you open it. Claude Code's answer also holds your account and
your own commands; arbitra reads the models and keeps nothing else (`packages/providers/src/transports/cli/models.ts`).

## Who receives it

Only the vendors of the models in your run. A run on the default lineup sends source to Anthropic (Claude Code) and
OpenAI (Codex); the template that adds Gemini also sends it to Google (Antigravity). Three ways to send less:

- **One vendor.** Choose models from one vendor for every role in New run. The run then sends your code to one
  company. Two or three vendors find more; one is still a full audit with every planned issue checked.
- **Your own models.** Any OpenAI-compatible endpoint works per role, including one on your own machine (the
  compatible templates in `examples/model-backed/` point at `http://127.0.0.1:8000/v1`). Nothing then leaves the
  machine. No local model has been through a full live run yet, so expect rough edges.
- **A smaller scope.** Audit one folder, or only a diff, instead of the whole repository.

## What the vendors do with it

That depends on your plan with each vendor, not on arbitra. On consumer plans the vendors may train on what you
send unless you turn it off (terms read October 14, 2026):

| Vendor | Consumer plan default | Where to turn it off |
|---|---|---|
| Anthropic (Claude Pro, Max) | used for training when "Help improve Claude" is on, including in Claude Code | claude.ai, Settings, Privacy |
| OpenAI (ChatGPT Plus, Pro) | "we may use your content to train our models"; Codex has its own setting for full environments | ChatGPT, Settings, Data controls: "Improve the model for everyone"; Codex settings |
| Google (Antigravity) | "We use Interactions to evaluate, develop, and improve Google and Alphabet research"; people may review them | Antigravity settings |

API and business plans are not used for training by default at Anthropic and OpenAI; Google's free Gemini API tier
may be, its paid tier is not. Check your own plan's terms before relying on this.

**Google's terms on using Antigravity through arbitra.** Google's FAQ says wrapping `agy` inside third-party
applications "is not supported under consumer plans", and its terms call accessing the service through third-party
software grounds for suspending the account (read October 22, 2026). Google's supported route for a tool like
arbitra is a Gemini API key from Google AI Studio. New run shows this beside the Antigravity CLI.

## What stays on your machine

- Runs, saved configurations and plans: `.runs` in the arbitra folder (for the Windows `.exe`,
  `%LOCALAPPDATA%\arbitra\.runs`), and the plan you choose to save in your project's `.arbitra/plans/`. A plan
  lists your project's open defects, security issues among them. arbitra no longer asks Git to leave it out, so you can
  push it; do not commit it to a public repository until those issues are fixed.
- The vendor CLIs' own conversation logs: arbitra asks Claude Code for no saved session and Codex for an ephemeral
  one unless a call needs a follow-up turn, and deletes each Antigravity conversation after the call.
- The folder names Browse shows in New run: the page on your computer asks arbitra on your computer for them. Only the
  folder you choose is kept, as the project.
- The run report you can copy for support holds no source code and no model output, and is masked like the rest.

## Reporting a problem

A finished or failed run's Summary offers **Report a problem**. It shows a short text for you to read, edit and copy:
arbitra's build, your system and Node version, each CLI's name, version and sign-in state, the run's mode, depth,
state and failure code, the vendors' models it used, and how many calls failed at which stage with which code. It
leaves out the project's name and paths, the scope, where the CLIs are installed, which API keys are set, times, and
every message a provider or CLI wrote (`runSummaryReport` in `packages/runtime/src/run-report.ts`).

arbitra sends nothing. The link opens an empty issue at <https://github.com/ServesYouRice/arbitra/issues>, with no
part of the text in its address. GitHub has the text once you paste it into its page, before you submit; issues there
are public. Saving a plan shares nothing. Earlier versions could open a filled-in issue when a plan was saved; that
choice is no longer read, and the browser forgets it.

**Copy a report to send** and **Read the report to send** give the full diagnostic report instead. It also names the
folders and files the run was set to read or leave out, where the CLIs are, which API keys are set (not their values),
times, and the masked messages of failed calls. Masking is pattern based, so read it before you share it.
