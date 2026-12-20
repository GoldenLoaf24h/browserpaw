# BrowserPaw Ultimate Edition Delivery Plan

This document is the execution baseline for the next BrowserPaw feature batch.
An implementation agent must read this document before changing code. The goal
is a complete, durable release candidate that can remain stable for a long
period after release. A partial implementation must not be presented as the
ultimate edition.

## 1. Product decisions that are already fixed

### 1.1 Version policy

- Keep the product version unchanged during implementation.
- Keep every package, plugin manifest, marketplace entry, skill mirror and
  generated artifact aligned with the current product version.
- Choose and apply the next release version only during the final release
  preparation phase.
- Follow `docs/VERSIONING.md` for the final version choice and parity checks.
- Do not push, tag, publish or deploy to production as part of development.
- Local deployment to the configured Chrome development directory is allowed
  for acceptance testing.

### 1.2 Search architecture

BrowserPaw will contain its own Native Host Search Core. The Search Core will
provide the product behavior associated with a local SearXNG-style aggregator
while remaining an original BrowserPaw implementation.

SearXNG is reference material for aggregation behavior, engine adapters,
parameter organization, result presentation and failure handling. BrowserPaw
must not package SearXNG, install SearXNG, call the SearXNG project API, or make
an external SearXNG instance part of the default product path.

The existing `searxng` provider and `BROWSERPAW_SEARXNG_URL` path must be
removed from the final core path or isolated behind an explicitly documented
compatibility experiment that is disabled by default. The final user-facing
Search Core must describe BrowserPaw sources and providers in BrowserPaw terms.

### 1.3 Search source selection

The first release candidate uses three source classes.

1. BrowserPaw keyless sources that require no user secret.
2. Optional API Providers such as Exa, Brave, Tavily or Serper.
3. Installed and enabled site plugins that expose a compatible research
   capability.

The router selects a path from intent and capability. It does not use one fixed
priority list for every request.

- Broad public research starts with Search Core aggregation.
- A request for a specific site uses that site's compatible plugin when one is
  installed and enabled.
- A page requiring JavaScript, a session or a login escalates to the browser.
- A download request uses the site's media capability and dependency contract.
- A request with an explicit provider or site constraint honors that choice and
  reports an actionable failure when the choice cannot run.

### 1.4 Local management access

The first release candidate includes a complete local Web management page.

- The default listener remains loopback-only.
- Host, Origin, Bridge Token and request validation remain mandatory.
- The management page must never expose API keys back to the browser or Agent.
- Tailscale and remote Agent control are excluded from this release.
- The management API keeps a clear extension point for a future remote access
  transport without enabling that transport now.

### 1.5 Research plugin preference

The setting that automatically adds newly installed compatible plugins to the
research candidate list is disabled by default. The user must enable it
explicitly.

### 1.6 Credentials

API Provider secrets use the Windows operating system credential store through
the Native Host credential boundary. Environment variables remain an explicit
fallback for headless development and CI. The UI and Agent output never expose
stored secret values.

### 1.7 Xiaohongshu profile and login

The official Xiaohongshu plugin uses a Chrome Profile selected by the user in
BrowserPaw settings. It never silently chooses an unrelated logged-in profile.

The user completes login in the selected profile. When QR login is required,
BrowserPaw crops the QR region and displays it in the user-facing handoff
surface. The QR image is excluded from Agent output, event summaries, logs,
diagnostics and stored learning data.

### 1.8 Plugin marketplace organization

The primary marketplace grouping is the website or capability domain. Source
labels appear inside each website block.

Each website block can label entries as:

- Official
- Learned
- Custom
- Reviewed third-party
- Imported third-party

Custom and third-party status are source labels. They are not the primary
marketplace category. A website can contain multiple capabilities and multiple
source labels.

## 2. Existing foundation and required correction

The repository already contains a useful foundation.

- `app/native-server/src/webfetch/` provides HTTP extraction, SSRF checks,
  anti-bot handling, throttling and site-memory escalation.
- `app/native-server/src/websearch/` provides keyless providers, optional API
  providers, URL normalization, local cache, circuit handling and optional
  parallel content extraction.
- `app/native-server/src/learned-recipes.ts` and the Browser Skill store provide
  learned workflow persistence and route matching.
- `app/native-server/src/management-service.ts` provides marketplace state,
  plugin installation, catalog refresh, capability summaries and media
  dependency management.
- `app/chrome-extension/entrypoints/options/` provides the Settings Center,
  marketplace, learning, overview and diagnostics surfaces.

The existing foundation does not satisfy the full plan yet.

- Current websearch provider execution can stop after the first successful
  provider. It must become a multi-source aggregation pipeline.
- Current provider configuration uses singular environment variables. It needs
  credential profiles, OS storage, key rotation and failure cooldowns.
- Current webfetch is URL-oriented. It needs a capability-aware route that can
  invoke an approved site plugin when intent and site match.
- Current marketplace trust fields exist, while website-block source labeling
  and learned capability presentation still need completion.
- Current Xiaohongshu support is a visible search reader. Login handoff,
  profile selection, QR privacy and richer note capabilities remain work.
- Current Options surfaces do not yet provide the complete Search Core management
  page and prominent overview search entry.

## 3. Target architecture

### 3.1 Native Search Core modules

Create a cohesive module boundary under `app/native-server/src/search-core/`.
The exact file names may change after implementation, while the contracts below
must remain recognizable.

```text
app/native-server/src/search-core/
  types.ts
  config.ts
  credentials.ts
  provider-registry.ts
  sources/
    bing.ts
    duckduckgo.ts
    brave.ts
    exa.ts
    tavily.ts
    serper.ts
  aggregator.ts
  rank-fusion.ts
  dedupe.ts
  retry-policy.ts
  circuit-breaker.ts
  cache.ts
  plugin-bridge.ts
  search-core.test.ts
```

Existing websearch code can be moved or wrapped when that preserves tested
behavior. Do not create a second unrelated search implementation.

### 3.2 Search Core request contract

The internal request contract must include:

- query text
- intent
- optional site constraint
- language
- time range
- result limit
- content fetch limit
- source policy
- provider policy
- timeout budget
- cancellation signal
- browser escalation policy
- plugin candidate policy

The response contract must include:

- normalized query
- selected path
- ordered results
- source list for each result
- canonical URL
- title and snippet
- published time when known
- freshness and relevance signals
- content extraction status
- plugin capability used when applicable
- attempted sources and structured failure codes
- browser escalation instructions when required
- partial-result indicator
- cancellation and timeout state

Result contracts must be JSON-safe, bounded and suitable for the CLI, Agent
Skill, management page and diagnostics view.

### 3.3 Provider adapter contract

Every source adapter must implement the same boundary.

- Validate and construct the request without accepting arbitrary headers or
  credentials from a recipe.
- Enforce an individual timeout and response byte limit.
- Return normalized raw hits with source identity.
- Classify rate limits, authentication failures, anti-bot responses, malformed
  data, timeouts and network failures separately.
- Redact secrets in errors and diagnostics.
- Participate in cancellation, throttling, retry and circuit state.
- Never return a fabricated result when the source is empty or unavailable.

### 3.4 Multi-source aggregation

Search Core must query eligible sources within a bounded concurrency budget.

1. Resolve eligible sources from intent, configuration and capability.
2. Start independent source requests with per-source budgets.
3. Continue collecting usable results after one source fails.
4. Normalize URLs, tracking parameters, titles and snippets.
5. Deduplicate exact canonical URLs.
6. Deduplicate near-identical pages using title, domain and content signals.
7. Merge source identities for the same result.
8. Apply rank fusion using relevance, freshness, source health, source
   diversity and duplicate penalties.
9. Enforce a domain diversity limit unless the user explicitly requests one
   site.
10. Return partial results with a clear attempted-source summary.

The aggregator must be deterministic for fixture inputs. Tests must prove that
source ordering does not make a lower-quality duplicate displace a unique
usable result.

### 3.5 API Key profiles

The credential model must support multiple keys per Provider.

- Each key has an opaque local identifier and a user-visible label.
- Secret material is stored in the OS credential store.
- Environment variables can supply a fallback key for development and CI.
- The runtime uses round-robin or health-weighted selection.
- A rate-limited or authentication-failed key enters cooldown.
- A successful request restores health gradually.
- Key values never appear in JSON results, logs, reports, screenshots or
  clipboard content generated by BrowserPaw.
- Removing a Provider removes its stored key references after confirmation.
- Import and backup flows exclude secret material.

### 3.6 Webfetch and plugin bridge

`webfetch` remains a safe content extraction operation and gains an explicit
capability route.

```text
intent classification
  -> native HTTP fetch when sufficient
  -> Search Core when the input is a research query
  -> site plugin when a compatible plugin is available
  -> browser escalation when JS, login or interaction is required
```

The bridge can invoke only installed, enabled and contract-validated plugins.
It must pass typed inputs, enforce declared domains, preserve source links and
return the plugin's declared result schema. Plugin output must carry a coverage
field such as `visible_only`, `public_http`, `authenticated_page` or
`partial_due_to_loading`.

The bridge must not turn webfetch into arbitrary recipe execution. A recipe
cannot provide installer commands, arbitrary external network policy, secret
access or a way around domain and user-intervention rules.

## 4. User-facing product design

### 4.1 Overview search entry

The Overview page must make the combined network search capability immediately
visible without overwhelming the existing dashboard.

The entry includes:

- a query field with keyboard submit
- a concise mode summary
- a result preview area
- source and plugin badges
- a link to full Search Core settings
- a browser escalation state when HTTP is insufficient
- a loading state that preserves layout height
- empty, partial, error and cancellation states

The design must reuse the existing visual language and spacing tokens. Large
empty regions should be removed through layout changes rather than by adding
more cards.

### 4.2 Search settings

Search settings use a compact progressive disclosure layout.

- Basic source controls are visible immediately.
- API Provider settings expand in place.
- Key labels and health states are visible without secret values.
- Plugin research candidates expand in place.
- New compatible plugins auto-add is an explicit checkbox and defaults off.
- Every expansion has open, close, reduced-motion and keyboard states.
- Transitions preserve surrounding layout and do not create ResizeObserver
  feedback loops.

### 4.3 Marketplace website blocks

The marketplace renders one website block per normalized primary domain or
declared site identity.

Each block shows:

- site icon and name
- capability count
- installed and active counts
- source badges
- login requirement
- optional media dependencies
- research-candidate state
- capability descriptions
- install, enable, disable and uninstall actions

The block remains useful when a website has no installed capability. Learned and
custom capabilities use the same site grouping as official capabilities.

### 4.4 Motion and interaction rules

Use the existing transition references as design inspiration while keeping one
consistent BrowserPaw motion system.

- Category changes use a restrained crossfade and position transition.
- Counts use a blur and digit transition with stable layout width.
- Repeated clicks coalesce into the latest requested state.
- Copy actions show a short check transition and restore their label.
- Progress uses a determinate bar when a measured percentage exists and a
  staged indeterminate treatment otherwise.
- Menus share one button, panel, shadow, radius and escape-key contract.
- Reduced motion disables transforms and continuous effects.
- Every animation must be covered by a stable DOM or component test where
  timing affects behavior.

## 5. Xiaohongshu official plugin scope

The official plugin is a first-class research capability, not a single search
recipe.

### 5.1 Profile selection

- Add a BrowserPaw-managed list of eligible local Chrome Profiles.
- Let the user select a Profile in Options.
- Persist only the selected Profile identity required to reopen it.
- Never copy cookies, tokens or local storage into BrowserPaw state.
- Show the selected Profile in the plugin settings and login handoff.
- Refuse execution when the selected Profile cannot be opened or verified.

### 5.2 Login state machine

The plugin must distinguish:

- ready and public
- ready and authenticated
- login page detected
- QR login available
- SMS or verification-code login available
- captcha or human verification required
- loading timeout
- blocked or unsupported page

Each state has a typed result and a user-facing recovery action. Authentication
failure must not be confused with an empty search result.

### 5.3 QR privacy flow

When a QR code is visible:

1. Detect the QR region from a bounded page screenshot or DOM geometry.
2. Crop only the QR region and the minimum context required for orientation.
3. Display the crop in the user handoff surface.
4. Exclude the crop from Agent tool output.
5. Exclude it from event logs, diagnostics, learning records, browser task
   receipts and persisted caches.
6. Poll only the login state needed to confirm completion.
7. Destroy the transient crop after the handoff expires or completes.

The implementation must include tests that assert the QR payload is absent from
Agent results and serialized diagnostics.

### 5.4 Research capabilities

Implement and test typed capabilities for:

- visible note search
- note detail
- author summary
- bounded image and video resource discovery
- source-linked result output
- explicit visible-only or partial coverage
- optional media export through the shared dependency contract

Use the `dots-search` project as a behavioral reference for result structure
and extraction ideas. Keep the BrowserPaw execution, privacy, validation and
fallback contracts authoritative.

## 6. Routing, learning and marketplace behavior

### 6.1 Agent route handshake

The route path must be cheap for the Agent to consume.

```text
read BrowserPaw skill
  -> classify intent and target site
  -> CLI capability preflight
  -> one concise capability hint
  -> selected native or plugin execution
  -> structured result or user handoff
```

The preflight response contains only the information needed for the next
decision.

- matching site and capability ID
- whether the capability is installed, active and verified
- whether login or a media dependency is required
- one executable recovery command when useful
- no duplicated catalog or skill text

The same read-only dependency warning appears once per plugin and task. A media
download retry checks dependencies again and reports missing dependencies on
every retry. A successful install clears the warning state.

### 6.2 Learning source model

Learned capabilities use the same validated skill and recipe contracts as
official capabilities.

- Candidate learning stays separate from active capability.
- Activation requires the existing independent verification contract.
- Learning records contain no credentials, QR images, raw page text, URLs with
  secrets, query strings containing secrets, or private session identifiers.
- A learned capability is grouped under its website block.
- The marketplace clearly identifies learned, custom and third-party sources.
- Removing a website capability removes its learned records according to the
  existing recovery policy and reports what was removed.

### 6.3 Marketplace trust and source labels

Keep the current trust verification model and extend the presentation model.

- Official bundled entries remain digest-verified.
- Reviewed third-party entries retain author, source URL and digest metadata.
- Imported third-party entries retain import provenance and digest metadata.
- Custom and learned entries show local origin and verification state.
- A source label must never imply that a third-party entry is official.
- Website grouping must not erase source provenance.

## 7. Implementation phases and exit gates

### Phase 0 — Inventory and contract freeze

Deliverables:

- current dirty work is preserved and classified
- the Search Core, plugin bridge, marketplace and login contracts are written
- current `searxng` compatibility code is listed for removal or isolation
- a fixture matrix and live acceptance matrix are created
- no product version bump

Exit gate:

- every public request and response field has an owner and test location
- no unresolved contradiction remains between local Search Core and external
  SearXNG usage

### Phase 1 — Search Core aggregation

Deliverables:

- multi-source adapters
- aggregator and rank fusion
- URL and content dedupe
- key profiles and OS credential boundary
- retries, cooldown, circuit handling and bounded concurrency
- CLI and Native contracts

Exit gate:

- deterministic fixtures cover two keyless sources, two API Providers, a rate
  limit, a malformed response, duplicate results and cancellation
- no secret appears in result, error or report fixtures
- one source failure still returns a truthful partial result when another
  source succeeds

### Phase 2 — Webfetch capability bridge

Deliverables:

- intent classification
- site capability preflight
- plugin invocation with typed input and domain validation
- browser escalation response
- unified citation and coverage fields

Exit gate:

- public HTTP, plugin, login-required and blocked flows each have separate
  fixtures and structured results
- arbitrary recipe execution cannot be reached through webfetch

### Phase 3 — Local management and Overview UI

Deliverables:

- Search Core management page
- Overview search entry
- Provider and key management
- research candidate controls
- website block marketplace layout
- unified motion system

Exit gate:

- keyboard and screen-reader paths work for settings, search, expansion,
  copy, install, uninstall and error recovery
- reduced-motion mode is stable
- the page remains usable at narrow and wide Chrome sizes
- no ResizeObserver loop or repeated count flicker is present

### Phase 4 — Xiaohongshu official plugin

Deliverables:

- selectable Profile
- login state machine
- user-only QR handoff
- richer search and detail capabilities
- media discovery and dependency integration

Exit gate:

- QR content is absent from Agent output, diagnostics and learning storage
- authenticated, unauthenticated, QR, captcha, empty and loading-timeout cases
  are distinguished
- at least two independent fixture inputs cover search and detail contracts

### Phase 5 — Routing, learning and marketplace completion

Deliverables:

- concise CLI preflight
- one-time read dependency prompt
- retry-visible download dependency prompt
- website blocks with source labels
- learned capability activation and rollback presentation

Exit gate:

- X and Xiaohongshu intent routing choose compatible installed capabilities
- an unavailable capability returns a recovery command without fabricating a
  result
- source labels remain correct for official, learned, custom and third-party
  entries

### Phase 6 — Hardening and release candidate

Deliverables:

- security review
- performance review
- documentation and Skill mirror synchronization
- local build and delivery verification
- final version alignment and release notes

Exit gate:

- all release gates pass
- current Chrome loads the verified build directory and reports the verified
  build ID
- all real UI acceptance cases pass
- product version is changed exactly once at final release preparation

## 8. Verification strategy

### 8.1 Fast local feedback

The implementation should provide a fast command for the affected package and
contract tests. It must be clearly labeled as a development check and must not
replace the release gate.

The fast path should run only the tests selected by changed module ownership,
plus type checking and generated-contract checks that are required by those
modules. It must never claim full coverage.

### 8.2 Full release gate

The full gate remains complete and fail-closed.

```powershell
pnpm verify
node scripts/validate-docs.mjs
node scripts/sync-skills.mjs --check
pnpm release:check
```

The verifier may parallelize independent read-only suites. It must preserve
the full required step list, report schema, failure propagation, source
fingerprint checks and artifact evidence checks.

### 8.3 Security acceptance

Cover at least:

- SSRF and private-network rejection
- local management origin and token checks
- credential store access boundaries
- secret redaction
- QR privacy
- plugin domain enforcement
- recipe program allowlists
- no arbitrary installer commands in plugin definitions
- no secret-bearing backup or learning record
- no public listener introduced by default

### 8.4 Performance acceptance

Measure and record:

- cold Search Core latency
- warm cache latency
- multi-source tail latency
- provider failure recovery time
- webfetch extraction latency
- plugin preflight latency
- route hint size
- Overview initial render and category transition stability
- full verification wall time

Optimize with budgets and evidence. Do not remove correctness gates to obtain a
smaller number.

## 9. Commit and delivery order

Keep local commits dependency-ordered so each commit can be reviewed and
reverted independently.

1. Contract and data model foundations
2. Search Core and credential boundary
3. Webfetch and plugin bridge
4. Local management and Overview UI
5. Xiaohongshu official capabilities and privacy handoff
6. Routing, learning and marketplace source model
7. Verification, documentation and performance hardening
8. Final release alignment

Each commit must include focused tests and generated mirrors required by its
change. Do not mix version bump, push or tag into feature commits. Do not call
the work complete until the final local Chrome acceptance and release gate have
both passed.

## 10. Definition of done

The ultimate edition is complete only when all of the following are true.

- BrowserPaw owns the Search Core aggregation behavior.
- No SearXNG package, installation or default API dependency exists.
- Multiple sources can be queried, merged, deduplicated and ranked honestly.
- Multiple API keys can rotate with health and cooldown state.
- Secrets use OS storage with an environment fallback and never leak.
- Webfetch can select native HTTP, Search Core, site plugin or browser
  escalation from intent and capability.
- The complete local management page exists and remains loopback-secure.
- Overview exposes the combined search capability clearly.
- New research candidates remain opt-in by default.
- Xiaohongshu supports selected Profile, login state handling, QR privacy and
  richer source-linked capabilities.
- QR images never reach Agent output, logs, diagnostics or learning storage.
- Marketplace entries are grouped by website with correct source labels.
- Learned, custom, official and third-party capabilities share one contract.
- Routing and dependency prompts reduce unnecessary Agent context and retries.
- The full release gate passes with complete coverage.
- The verified build is loaded and accepted in daily Chrome.
- The version changes only during final release preparation.
- No push, tag or production publication occurs without a separate explicit
  release instruction.
