# Reapply and merge checklist

Use this procedure either to rebuild the fork from fresh upstream or to verify a
large upstream merge. It prioritizes behavioral contracts over old patch shape.

## A. Capture the current state

```sh
git status --short --branch
git fetch origin
git rev-list --left-right --count HEAD...origin/main
git log --no-merges --reverse --oneline origin/main..HEAD
git diff --name-status origin/main..HEAD
```

Before a risky rebuild, create a named backup branch from the current fork head.
Keep untracked scratch files out of the implementation inventory.

For normal recurring merges, verify that the upstream parent of the previous merge
is still an ancestor of `origin/main`. If yes, perform a normal merge; large commit
counts alone do not imply rewritten history.

## B. Fresh-fork reapplication order

Create a work branch from current `origin/main`. Do **not** cherry-pick merge commits.
Use the active commits in `live-delta-manifest.md` as reference patches, but transplant
intent into current upstream architecture.

### 1. Profiles persistence and domain

1. Add `profiles.items` and `profiles.active` schema keys.
2. Add per-profile dirty tracking and locked freshest-file merge in `Settings`.
3. Keep terminal profile identity immutable during sync/reload/save/deletion; only
   same-name model/thinking snapshots synchronize.
4. Preserve upstream's `shouldWrite` gate in `#saveNow`, setting it for changed
   profile snapshots even when root settings are unchanged. Upstream also skips
   writes when serialized content is identical: concurrency tests must synchronize
   on the locked read, not wait indefinitely for a temp-file write that is elided.
5. Persist session header profile name + snapshot and bind it before model restoration.
6. Add `config/profiles.ts`; every API accepts the session `Settings` instance and every
   mutation uses `setProfileItem` or `deleteProfileItem`.
7. Add `/profiles` registry/context/delegate/controller layers.
8. Add `app.profile.cycle = alt+c`; keybind cycle uses/reports `ctx.settings`.
9. Run `profile-terminal-identity.test.ts` (all 20 numbered contracts), process,
   multi-instance, resume, keybind, and advisor coupling suites.
10. Granular role edits update only that role in the active profile; never replace
    its whole role map from a stale/incomplete root projection. Full replacements
    and explicit default clears remain intentional. Test disk reopen, not just memory.
11. Exercise A→B→A through actual session requests and footer rendering. A bound
    profile lacking an effective default must warn and block requests, not silently
    dispatch to the previous runtime; unbound automatic sessions remain supported.

### 2. Advisor synchronization

1. Add `ModelRegistry.onModelsUpdated` listener storage, unsubscribe contract, and an
   emit after the canonical runtime-discovery model list settles.
2. Subscribe `AgentSession` during construction and unsubscribe during dispose.
3. Add `refreshAdvisors`, `ensureAdvisorsBuilt`, and `applyProfileToSession`.
4. Make both slash-command switch and keybinding cycle call the centralized session
   method.
5. Preserve `setAdvisorEnabled` runtime settings override so spawned subagents inherit
   the current toggle.

### 3. `/accounts`

1. Add routing-disabled persistence and all three AuthStorage selection seams.
2. Add `LogoutAccount.routingDisabled` projection.
3. Extend OAuth selector mode with `manage`.
4. Add account-manager component and selector-controller flow.
5. Add context/delegate and `/accounts [provider]` registry entry.
6. Manually verify persistence, sibling exclusion, assignment reset, and all-disabled
   fallback; dedicated automated coverage is still missing.

### 4. Provider/auth fixes

Apply independently so each can be reviewed and tested:

1. Gemini named-tool choice.
2. Gemini final-system-part tool-call nudge.
3. Venice host classification and Qwen OpenAI thinking format.
4. Venice `supportsFunctionCalling: false` mapping.
5. Codex safety refusal source classification, agent fallback, retry/persistence
   handling, and OAuth identity tag.
6. K12 paid-plan token.
7. Google `resource_exhausted` usage-limit exclusion.
8. Anthropic 30-second retry cap.

Never edit generated catalog JSON for Venice.

### 5. Memory and runtime

1. Add `hindsight.reflectTimeoutMs` schema/env/config/client/tool flow.
2. Union `recall` and `reflect` into current upstream `XDEV_KEEP_TOP_LEVEL`.
3. Add `isEpipe` and the closed generic EPIPE guard beside upstream postmortem guards.
4. Add GUI external-editor wait injection.
5. Restore `PI_MCP_TIMING` around current MCP connect/list lifecycle.
6. Keep `jsonStringify` registered while agent frontmatter uses it.
7. Decide deliberately whether to keep the dormant incremental backoff utility.
8. On Windows, keep Puppeteer's `--enable-automation` default in the headless
   browser launch. Current Chrome can exit with code 0 before CDP opens when that
   flag is suppressed; retain `--disable-blink-features=AutomationControlled` for
   `navigator.webdriver`.
9. Preserve advisor config provenance, per-tool successful/attempted status, and
   process-startup reconstruction from named advisor transcripts.
10. Reapply Memory Advisor retrieval enforcement: the interval setting, per-advisor
    classifier/state, instruction artifact injection, per-slug injection counter,
    runtime signature/settings-selector rebuild wiring, and structured/text/TUI
    `/advisor status` telemetry.
11. Preserve the fork's remote-first automatic default only for unconfigured,
    provider-native-capable GPT/Codex candidates; upstream owns `/compact remote`,
    transport, fallback, and lifecycle semantics.
12. Preserve globally persisted `/tryshake on|off|status|step <tokens>` settings;
    session boundaries reset consumed checkpoint marks only. Million-token models
    check at 275k then the configured step; retain post-shake re-anchoring and
    automatic compaction's one-attempt preflight/fallthrough across recursion.
13. Preserve configured `no-log:true` propagation in Chat, Responses, and Anthropic,
    post-payload-hook assertions, and central serialized-fetch guard. Byte bodies
    (including CCH UTF-8 views) must be verified without silently dropping demand.
    Run `provider-no-log-contract.test.ts` after every transport merge.
14. Preserve `/usage` Accounts view and automatic multi-account default. Keep every
    report's identity/plan/window values distinct, reuse fetched reports, and retain
    `a` accounts, `o` overview, Enter classic details, and scrolling. Run
    `usage-dashboard.test.ts` and `issue-6767-usage-command-streaming.test.ts`.

### 6. Generated and optional files

- Regenerate docs/tool views/catalog outputs using current upstream scripts.
- Do not restore deleted legacy bundled key/registry files.
- Review `.gitignore` additions for the current environment rather than copying
  historical duplicates.
- Add changelog entries only under current `[Unreleased]` sections.

## C. Recurring conflict recipes

### `packages/ai/src/error/rate-limit.ts`

Take upstream's newest expanded usage-limit pattern, then remove
`resource.?exhausted`. Keep the rationale adjacent to the pattern and decision tree.
Also re-add the optional `quotaCooldownMs` parameter on
`calculateRateLimitBackoffMs` (quota class + conservative default arm only) and the
exported `DEFAULT_QUOTA_EXHAUSTED_BACKOFF_MS`; upstream's signature takes `reason`
alone, so a merge that adopts the upstream function whole silently re-pins the
cooldown at 30 minutes.

### `packages/ai/src/auth-storage.ts`

Adopt upstream's current credential-block method signature and ranking logic, then
restore routing-disabled checks at generic candidate, sticky identity, and OAuth
resolution seams. Preserve K12 paid classification separately.

### `packages/coding-agent/src/tools/xdev.ts`

Union additions. Required fork entries are `recall` and `reflect`; required upstream
entries at the audit baseline include `todo`, `ask`, `grep`, and `web_search`.

### `packages/coding-agent/src/config/model-registry.ts`

If upstream replaces the refresh subsystem, keep its architecture and re-home
`#emitModelsUpdated` immediately after the final model list settles. Retain listener
registration and exception isolation.

### `packages/coding-agent/src/session/agent-session.ts`

Union subscription fields/dispose cleanup, profile/advisor methods, advisor toggle
inheritance, and Codex refusal/account annotation with upstream session lifecycle.
Do not force old hooks into removed fields.

### `packages/coding-agent/src/config/settings.ts`

Reapply per-profile-name merge inside the current locked freshest-file save path.
Never replace upstream locking/save semantics wholesale.

### `packages/utils/src/postmortem.ts`

Keep upstream's specific IPC/cleanup guards and the fork's broad `isEpipe` guard as
separate closed blocks.

### `packages/coding-agent/src/tools/browser/launch.ts`

Managed `browser.open` selects headed, global, persistent Chromium even for
omitted/false flags. Explicit or configured relay selection instead controls
the user's browser through the extension; targets can be adopted without URL
navigation. Never silently replace a failed relay with a managed profile.
Retain relay opt-out/kill-switch, borrowed-tab detach, and managed-only window
activation/persistence operations. Other incompatible external opens fail.

Keep `--enable-automation` on Windows. Headed daemons need `windowsHide:false`, no
`--no-startup-window`, and activation/minimized-window restoration on every open.
Global launches remove positional `about:blank`, use `--restore-last-session`, retain
session files and existing preferences, and remain persistent at broker level.
Owner disposal disconnects persistent global tabs; explicit close still closes and
confirms target destruction. Never reap legacy global headed targets as orphans.

Verify global policy, persistence, orphan-registry and lease suites plus a disposable
headed-browser restart smoke; never use personal/global authentication profiles in tests.

### External editor terminal handoff

Keep paired `stop({ preserveHistory: true })` / `start({ preserveHistory: true })`
for prompt, hook, todo, plan and annotation editors. Stop clears only mutable
chrome and parks its anchor; resume preserves retired history through delayed
host resizes through the first completed resize after real user input. Never
clear protection on a typing-only paint: host restoration can arrive afterward.
Do not replace this with a global `preserve` setting or full-ledger Ctrl+G redraw.
Verify `history-frame-plan` and native backend handoff tests plus real ConPTY
output capture; assert all committed rows survive and normal later resizes work.

### Selected message editing and deletion

Preserve `session-edit-codec.ts` (Markdown / strict YAML with literal blocks and
opaque attachment references) and `session-message-delete.ts` (linked-tool deletion
planning). Keep the direct `yaml` dependency in the workspace catalog.

`AgentSession.beginMessageEdit` / `commitMessageEdit` and `beginMessageDelete` /
`commitMessageDelete` guard busy state, session identity, stale snapshots and
concurrent admission. Commit through `SessionManager.rewriteEntryAtomically`;
deletion uses `deleteMessagesAtomically` and the `guardJournal` fence, not
`discardEntryDurably` (which can leave the message in an inactive branch).
Retain rollback on publish failure, branch reparenting, `activeLeafId` repair,
index rebuild and durable leaf selection. Validate compaction/summary references
before deletion; confirmation must disclose linked tool and label changes.

After mutation rebuild live agent context, invalidate provider replay/signatures
where necessary, and reset advisor runtimes. Do not rerun tools or silently
regenerate summaries. Preserve unchanged/cancelled edits as disk no-ops and keep
the edited draft available when parsing or a newly busy session prevents saving.

Wire `onEdit` / `onDelete` into BOTH `TreeSelectorComponent` and
`RewindSelectorComponent` (the default double-Escape view). Keep Ctrl+G routed
to the focused selector rather than the prompt editor, and register
`app.message.delete` as Ctrl+Delete with configurable/unbound semantics.
Preserve native actions, label/search input, selector state after reopening,
confirmation before deletion, and base-transcript refresh after a saved change.
External editing must use the history-preserving terminal handoff above.

```sh
bun test packages/coding-agent/test/agent-session-message-edit.test.ts packages/coding-agent/test/agent-session-message-delete.test.ts
bun test packages/coding-agent/test/session/session-edit-codec.test.ts packages/coding-agent/test/selector-controller-message-edit.test.ts packages/coding-agent/test/input-controller-keybindings.test.ts packages/tui/test/selector-picker-native.test.ts packages/tui/test/timeline-picker-native.test.ts
```

Also smoke an actual editor subprocess and reopen the resulting JSONL; verify
the real selector action and that deletion keeps later messages and branches.

### Local message-count compaction

Preserve `compact-merge-types.ts`, the pure `compact-merge.ts` planner, and
`AgentSession.compactMerge`: clone-only tool/assistant shaking followed by
role-labelled text packing, with recovery artifacts and one guarded atomic
compaction append. Original journal entries remain untouched.
Append the eval-state snapshot within that atomic batch, then use maintenance's
shared `completeCommittedCompaction` to refresh context, reset checkpoints and
native-failure state, and emit `session_compact` exactly once. Release local
mutation guards before awaiting extension hooks so they can append context
without deadlocking; hook failures do not undo an already committed boundary.
Refresh the TUI even when a post-commit hook reports an error.
Keep recent complete turns and tool pairing. Ordinary images pack in ordered
`compactMergeArchive.blocks` via `compact-merge-archive.ts`; never pin the whole
remaining history because an image precedes the first retained user turn.
Preserve blob refs on disk and hydrate via the session manager's image resolver.
Keep `archiveKind: "messages"` / `historyArchiveKind` through runtime conversion
so ordinary images use normal vision pricing, not Snapcompact frame eviction.
Unknown opaque media remains protected. The 4K manual-shake tail is a preference:
stop extending it when that would consume all history or exceed the count budget.
Legitimate dangling calls are stripped by the normal context projection.
Explicit count errors are switch-only fallback failures, not token-overflow
vetoes; try the next usable route before suggesting `/compact-merge` on chain
exhaustion. Preserve genuine usage-backed overflow and replay-safety checks;
do not automatically invoke LLM compaction for a count-only failure.
Preserve nativePrefix replay anchoring across packing: keep opaque native state
separate from packed turns and protect leading Anthropic assistant/tool groups.
Replacement compaction consumes both regions, retires inherited native keys,
and preserves fresh hook payloads. Core prepareCompaction must retain the packed
tail and allow immediate replacement. Do not restore the blanket remote refusal.
Survival check: search nativePrefix in compact-merge.ts, compact-merge-archive.ts,
session-context.ts, session-maintenance.ts and packages/agent/src/compaction/compaction.ts.

Keep lifecycle TUI/ACP/RPC registration and the print-mode local-command allowlist.

```sh
bun test packages/coding-agent/test/agent-session-compact-merge-lifecycle.test.ts packages/coding-agent/test/compact-merge-planner.test.ts packages/coding-agent/test/compact-merge-media.test.ts packages/coding-agent/test/compact-merge-error-recovery.test.ts packages/coding-agent/test/slash-commands/compact-merge.test.ts packages/coding-agent/test/session/provider-image-budget.test.ts packages/agent/test/image-tokens.test.ts
```

Smoke actual local Chat Completions conversion before/after, zero model calls,
reopened session equivalence and original branch-entry preservation.

### Explicit Snapcompact frame removal

Preserve `/shake snapcompact-images`, `drop-snapcompact-images.ts` and the
guarded `AgentSession.dropSnapcompactImages` rewrite. Save a recovery artifact
with real frame bytes before removing archive state, including cached
`withoutThinking` variants. Keep text edges, never expand full source into the
active prompt, and leave ordinary/source images and unrelated preserveData alone.
Use the journal freshness fence and rollback; refresh model context and usage.
Reader renders finishing after removal must not recreate the deleted archive.
Keep TUI/ACP/RPC parsing plus explicit print-mode dispatch for this subcommand.

```sh
bun test packages/coding-agent/test/agent-session-drop-snapcompact-images.test.ts packages/coding-agent/test/slash-commands/drop-snapcompact-images.test.ts packages/coding-agent/test/slash-commands/shake.test.ts
```

### `packages/coding-agent/src/session/session-maintenance.ts`

Take upstream's full ordered maintenance dispatcher, including retries,
native-failure boundaries, dead-end recovery, continuation logic, and
`compaction.methodOrder`. Reapply fork try-shake as an optional preflight around that
dispatcher. Do not restore the retired `compaction.strategy`,
`compaction.remoteEnabled`, or `resolveAutoCompactionAction` compatibility layer;
v17.4's remote-first default order supersedes it.

### `packages/agent/src/tokenizer.ts`

Take upstream wholesale. Upstream's local `countTokensNat` wrapper absorbs the
stale-addon `Encoding` rejection and returns `exact: false`, which supersedes the
fork's injected `NativeTokenCounter` and `isUnsupportedNativeEncodingError`. Delete
both rather than reviving the constructor parameter, and expect strict mode to
degrade to the byte bound instead of throwing.

### `packages/catalog/src/compat/openai.ts` and `compat/resolve.ts`

Take upstream wholesale. Host-keyed thinking dialects (including the fork's Venice
Qwen `enable_thinking` carve-out) now live in the compiled KDL compat rules behind
`resolveModelPolicy`; `buildOpenAICompat` no longer exists. Port any test that
imported it to `resolveModelPolicy(spec).compat`.

### `packages/catalog/src/model-manager.ts`

Union the result shape: fork `fetched` (remote attempt made this cycle) plus
upstream `source`/`updatedAt`. Every return path must set all three; the cache
fast path is `fetched: false`. Keep `cacheCanServeModels` in the
`hasUsableFreshCache` gate — without it an empty discovery row is reported as a
usable cache and the provider sits at `0 models` for the whole TTL.

### `packages/coding-agent/src/config/model-discovery.ts` and `model-provider-discovery.ts`

Compose, never choose: the discovery source URL is `discovery.baseUrl ?? baseUrl`,
then upstream `injectV1` decides whether `/v1` is injected, and the inference URL
stays the provider's own. Discovery state keeps fork `attemptedAt` next to upstream
`source`.

### `packages/coding-agent/src/config/models-config-schema-bundle.ts`

Union the `discovery` schema keys (`baseUrl`, `auth`, `injectV1`) and keep every
side's `narrow` validation branch; each key has its own type/scope error message.
Also union the provider-level `tls` block (`rejectUnauthorized`). It is provider
scope, not per model — `modelOverrides` cannot express it.

### Per-provider `tls` propagation (`model-patch.ts`, `model-registry.ts`, `catalog/types.ts`)

`tls` travels everywhere `transport` travels. On any conflict in these files,
check all six seams: `Model.tls` in `catalog/types.ts`, `ProviderOverride.tls`,
both `mergeDiscoveredModel` branches (`?? existing.tls ?? model.tls` and the
`!== undefined` spread), `#applyProviderTransportOverride`, every
`Pick<ProviderOverride, …>` union that lists `"transport"`, and the two
registry records (`overrides.set(providerName, {…})` and
`discoverableProviders.push({…})`) plus `DiscoveryProviderConfig`. Discovery uses
`#providerDiscoveryContext(providerConfig)`, NOT the bare `#discoveryContext()` —
the `/models` probe is where an untrusted certificate surfaces first.

### `packages/tui/src/overlays/model-hub.ts`

Keep the fork's `awaitBackgroundRefresh` ordering, the hidden/re-probed
provider sets and `#initialRegistrySync` — but hydrate with upstream's
`refresh("online")`, NOT `refresh("offline")`. Offline hydration serves whatever
the cache holds, so a provider that once answered with an empty catalog showed
`0 models` under "Using cached model list …" until a manual F5, and a revived
local endpoint was never resurfaced (upstream #2761). The contract the fork
tests pin is the ORDER (startup discovery settles → hydrate → probe empties),
not the strategy name.

Also call `modelRegistry.reloadConfigFromDisk()` before the first
`#syncFromRegistryState()`. The registry otherwise only re-reads `models.yml`
inside async `refresh()`, so the synchronous first paint shows the startup config
and a just-edited provider looks unsaved.

### `packages/coding-agent/src/session/retry-fallback-chains.ts` and `turn-recovery.ts` (chain walk)

Adopt upstream's resolution ladder (exact model key → longest wildcard → hinted
role → matching role with `default` preferred → `default`), then re-apply these
fork deltas:

1. `retryFallbackChainContainsSelector` — keep the exported helper, and keep it
   independent of `getRetryFallbackEffectiveChain` (a wildcard key synthesizes
   the active model as its own primary, so a chain-index test always matches).
2. `retryFallbackChainKeys` must gate the pin on that helper. Upstream's body is
   the unconditional `[pinned, current]`; restoring it re-breaks a configured
   `model -> [fallback]` mapping whenever a stale pin from an earlier hop
   survives a model change (`/advisor configure`, profile sync, context
   promotion). The advisor path passes its own `pinnedRole` and relies on the
   same gate.
3. Primary restoration requires twelve minutes since first fallback activation
   (`startedAt`) AND `succeeded || chainExhausted`. Cooldown, pin, and `never`
   still gate it. Keep `#isRetryFallbackPrimary` exclusions so wrap-around cannot
   bypass restoration; a failed slow request must dispatch the next fallback.
4. Fallback errors stay provider/model-qualified and visible after retry recovery
   or exhaustion. Preserve the shared transcript formatter and pinned-banner parity;
   do not restore hiding of superseded HTTP errors or compact-away their bodies.

### `packages/tui/src/chrome/transcript-container.ts`

Union: upstream `resetStableEmission` and the fork's `isBlockLive`, with
`canRemoveBlock` delegating to `isBlockLive`. `showStatus` may only mutate a live
block, so losing `isBlockLive` silently drops status messages into scrollback.

### `packages/coding-agent/src/sdk.ts` and `session/agent-session-types.ts`

Preserve `sessionProfile?: string | null` (`null` = legacy-unbound) and prepared
extension forwarding. Restore advisor tool usage through `loadAdvisorTranscriptCosts`
and its optional `toolStatsBySlug` in the same bounded background snapshot as costs;
merge live deltas and discard stale session generations. Never add a second startup scan.

### `packages/coding-agent/src/session/session-manager.ts`

Union the rollback snapshot: fork `loadedExistingSession` and profile
name/snapshot alongside upstream `fallbackRuntimeOnly`, and take upstream's
`structuredClone(this.#header)` (moveTo mutates the header in place).

### `packages/coding-agent/src/session/session-maintenance.ts` (compaction fallback)

Keep upstream's candidate loop and native-failure precedence. Reapply on top:
`retry.fallbackChains` models appended to `resolveCompactionModelCandidates`,
and the `#compactWithFallbackModel` catch arms that advance on `UsageLimit`
(always) and `Transient` (only while another candidate remains), plus the tail
that rethrows the remembered provider error instead of the credentials message.
Never reorder those arms ahead of the `NativeCompactionError` branch.

### Fork test files that conflict (`advisor-toggle`, `input-controller-keybindings`, …)

Both sides' tests are additive: keep every `it` block and merge the import lists.
A pick-a-side resolution here silently deletes contract coverage.

### Catalog capability promotion and Kimi K3.1 Pro

Keep `reasoning-effort-capable` and its `applyCapabilityCorrections` consumer;
metadata-poor gateway rows otherwise lose their effort controls. Kimi K3.1 Pro
and Highspeed use narrowly scoped missing-only `context-window-fallback` and
`max-tokens-fallback`, consumed before generic discovery defaults. Preserve
explicit smaller host limits and do not broaden the rule to all K3 models.
Current and legacy discovery cache namespaces must advance together.

### Generated-file delete/modify conflicts

Accept upstream deletion when the source subsystem is gone. Regenerate from live
sources; never preserve stale generated output merely because the fork modified it.

## D. Fast survival audit

```sh
git grep -n "appendGeminiToolCallNudge"
git grep -n "buildNamedToolChoice" packages/coding-agent/src/utils/tool-choice.ts
git grep -n "venice" packages/catalog/src/hosts.ts packages/catalog/src/compat/openai.ts
git grep -n "supportsFunctionCalling" packages/catalog/src/provider-models/openai-compat.ts
git grep -n "reasoning-effort-capable" packages/catalog/src/compat/rules/classes
git grep -n "reasoningEffortCapable\|contextWindowFallback" packages/catalog/src/build.ts packages/catalog/src/compat/axes.ts
git grep -n "kimi-k3.1-pro" packages/catalog/src/compat/rules/classes/kimi.kdl
git grep -n "CODEX_CONTENT_FLAG_MESSAGE"
git grep -n "annotateAssistantErrorWithAccount"
git grep -n "k12: true" packages/ai/src/auth-storage.ts
git grep -n "MAX_RETRY_DELAY_S = 30"
git grep -n "resource.?exhausted" packages/ai/src/error/rate-limit.ts
git grep -n "handleProfilesCommand"
git grep -n "setProfileItem"
git grep -n "applyProfileToSession"
git grep -n "onModelsUpdated"
git grep -n 'a accounts · o overview' packages/tui/src/overlays/usage-dashboard.ts
git grep -n 'card.accounts > 1' packages/tui/src/overlays/usage-dashboard.ts
git grep -n 'opens separate account limits' packages/tui/test/usage-dashboard.test.ts
git grep -n "app.profile.cycle"
git grep -n "setRoutingEnabled"
git grep -n "routingDisabled"
git grep -n "hindsight.reflectTimeoutMs"
git grep -n "HINDSIGHT_REFLECT_TIMEOUT_MS"
git grep -n "recall: true" packages/coding-agent/src/tools/xdev.ts
git grep -n "reflect: true" packages/coding-agent/src/tools/xdev.ts
git grep -n "isEpipe"
git grep -n "PI_MCP_TIMING"
git grep -n "jsonStringify"
git grep -n 'process.platform !== "win32"' packages/coding-agent/src/tools/browser/launch.ts
git grep -n "toolStatsBySlug"
git grep -n "Tools usage (successful/attempts)"
git grep -n "advisor.memoryReminderInterval"
git grep -n "Memory reminder injections"
git grep -n "setTryShakeEnabled"
git grep -n 'name: "tryshake"'
git grep -n "isBlockLive" packages/coding-agent/src/modes/components/transcript-container.ts packages/coding-agent/src/modes/utils/ui-helpers.ts
git grep -n "sessionProfile" packages/coding-agent/src/sdk.ts packages/coding-agent/src/session/agent-session-types.ts
git grep -n "profileSnapshot\|loadedExistingSession" packages/coding-agent/src/session/session-manager.ts
git grep -n "bindSessionToProfile\|captureTerminalProfileActivation" packages/coding-agent/src/config/settings.ts
git grep -n "shouldWrite = true" packages/coding-agent/src/config/settings.ts
git grep -n "reprobeHiddenOptionalProviders\|initialRegistrySync" packages/tui/src/overlays/model-hub.ts
git grep -n "cacheCanServeModels" packages/catalog/src/model-manager.ts
git grep -n "No models cached for this provider" packages/tui/src/overlays/model-hub.ts
git grep -n "discovery.baseUrl\|injectV1" packages/coding-agent/src/config/model-discovery.ts packages/coding-agent/src/config/models-config-schema-bundle.ts
git grep -n "attemptedAt" packages/coding-agent/src/config/model-provider-discovery.ts
git grep -n "fetched" packages/catalog/src/model-manager.ts
git grep -n "auth-none\|openai-models-list-bare-context" packages/coding-agent/src/config/model-registry.ts
git grep -n "describeFallbackReason" packages/coding-agent/src/session/retry-fallback-chains.ts
git grep -n "retryFallbackChainContainsSelector" packages/coding-agent/src/session/retry-fallback-chains.ts packages/coding-agent/src/session/turn-recovery.ts
git grep -n 'chainExhausted\|startedAt\|isRetryFallbackPrimary' packages/coding-agent/src/session
git grep -n "reanchorTryShakeCheckpoint" packages/coding-agent/src/session/session-maintenance.ts
git grep -n "retryFallbackChainModels" packages/coding-agent/src/session
git grep -n "exhaustedFailure" packages/coding-agent/src/session/session-maintenance.ts
git grep -n "exceededbudget" packages/ai/src/error/rate-limit.ts
git grep -n "or \] reorder" packages/tui/src/overlays/model-hub.ts
git grep -n "withInsecureTlsInit" packages/utils/src/tls-fetch.ts packages/ai/src/utils/transport-fetch.ts
git grep -n "wrapFetchForInsecureTls" packages/utils/src/tls-fetch.ts packages/coding-agent/src/config/model-registry.ts
git grep -n "model.tls" packages/ai/src/utils/transport-fetch.ts
git grep -n "tls" packages/catalog/src/types.ts packages/coding-agent/src/config/model-patch.ts
git grep -n "providerDiscoveryContext" packages/coding-agent/src/config/model-registry.ts
git grep -n "reloadConfigFromDisk" packages/coding-agent/src/config/model-registry.ts packages/tui/src/overlays/model-hub.ts
git grep -n "retry.quotaCooldownMs" packages/coding-agent/src
git grep -n "DEFAULT_QUOTA_EXHAUSTED_BACKOFF_MS" packages/ai/src/error/rate-limit.ts
git grep -n "refusalModelsTried" packages/coding-agent/src/advisor/runtime.ts
git grep -n "noMcp" packages/coding-agent/src/cli/args.ts packages/coding-agent/src/cli/flag-tables.ts
git grep -n "getDbBusyTimeoutMs" packages/coding-agent/src/commit/conventional/cache.ts packages/metaharness/src/tb/store.ts
git grep -n "clearRetryFallbackToPrimary\|clearRetryFallback" packages/coding-agent/src/session packages/coding-agent/src/slash-commands/builtin-providers.ts
git grep -n "retryFallback\|#findEphemeralFallbackCandidate" packages/coding-agent/src/session/agent-session.ts packages/coding-agent/src/session/btw-turn.ts
git grep -n "includeInactiveTools" packages/agent/src/agent.ts
git grep -n "nonStreaming" packages/catalog/src/types.ts packages/catalog/src/compat/resolve.ts packages/ai/src/providers/anthropic.ts
git grep -n "createJournalGuard" packages/coding-agent/src/session
git grep -n "isMcpToolAllowed\|isMcpServerAllowed" packages/coding-agent/src
git grep -n "isSkillAvailable\|hideKeywords" packages/coding-agent/src/extensibility
git grep -n "previousTranscript" packages/coding-agent/src/modes/utils/ui-helpers.ts
git grep -n "editable" packages/tui/src/prompt/queued-messages.ts packages/coding-agent/src/modes/utils/ui-helpers.ts
git grep -n "providerPolicy.guardStream" packages/coding-agent/src/sdk.ts packages/coding-agent/src/session/agent-session.ts
```

Interpret the `resource.?exhausted` result carefully: the fork contract requires that
it be absent from `USAGE_LIMIT_PATTERN`; explanatory comments may still contain it.
A source grep is only a merge audit, never a substitute for behavioral tests.

## E. Focused test matrix

Run direct Bun tests from each package so package-level CI wrapper scripts do not
expand a file argument into a large test bucket.

```sh
(cd packages/coding-agent && bun test \
  test/build-named-tool-choice.test.ts \
  test/profiles.test.ts \
  test/profiles-multi-instance.test.ts \
  test/agent-session-advisor-model-sync.test.ts \
  test/model-registry-models-updated.test.ts \
  test/memory-tools.test.ts \
  test/write-xdev-dispatch.test.ts \
  test/tools/browser-launch.test.ts \
  test/tools/browser-tab-evaluate.test.ts \
  test/session-maintenance-compaction-action.test.ts \
  test/shake.test.ts \
  test/slash-commands/tryshake.test.ts \
  test/advisor/config.test.ts \
  test/advisor/transcript-recorder.test.ts \
  test/advisor/memory-reminder.test.ts \
  test/advisor-memory-reminder-integration.test.ts \
  test/advisor-toggle.test.ts \
  test/modes/controllers/advisor-status-command.test.ts \
  test/modes/controllers/selector-controller-model-writes.test.ts \
  test/provider-insecure-tls.test.ts \
  test/models-yml-live-reload.test.ts \
  test/zero-model-cache-recovery.test.ts \
  test/quota-cooldown-setting.test.ts \
  test/retry-fallback-stale-pin.test.ts \
  test/model-hub.test.ts \
  test/flag-tables.test.ts)

(cd packages/catalog && bun test \
  test/venice-qwen-thinking.test.ts \
  test/venice-tool-support.test.ts \
  test/context-window.test.ts \
  test/build.test.ts \
  test/zero-model-cache.test.ts)

(cd packages/ai && bun test \
  src/providers/__tests__/openai-codex-error.test.ts \
  test/auth-storage-codex-selection.test.ts \
  test/rate-limit-utils.test.ts \
  test/quota-cooldown-override.test.ts \
  test/anthropic-client.test.ts \
  test/anthropic-stream-timeout.test.ts)

(cd packages/utils && bun test test/postmortem-epipe.test.ts)

(cd packages/tui && bun test test/usage-dashboard.test.ts test/status-line-model.test.ts && bun run check:types)
# Model-hub integration coverage remains in packages/coding-agent/test/model-hub.test.ts.
```

Then run targeted lint/format/type checks for touched packages: `bunx oxlint <paths>`,
`bunx oxfmt <paths>`, and each package's `bun run check:types` (tsgo). Biome was
removed upstream in v18.1.x — do not reach for `bunx biome check`, which now reports
rules the repo no longer enforces. If upstream itself currently fails a package
type-check, record the exact external/upstream diagnostics separately from fork
regressions; do not hide fork-specific errors among them.

## F. Manual contracts still lacking tests

- `/accounts`: two-account toggle, restart persistence, sibling exclusion, assignment
  reset, and all-disabled fallback.
- Hindsight: setting and env override, timeout abort, actual-duration error message.
- xdev: recall/reflect direct top-level presence and absence from mounted registry.
- Google request: nudge appended once to final system part.
- External editor: wait flag injected once for each supported GUI launcher.
- MCP timing: unset has no output; set prints sorted connect/list table.
- Agent frontmatter: names/descriptions containing quotes, backslashes, and newlines.
- Advisor runtime toggle: newly spawned subagent inherits the live parent toggle.
- Advisor session switch: historical target-session tool totals currently rehydrate
  only after process restart/resume, not an in-process switch.

## G. Finish and update handbook

1. Confirm no unresolved markers or unstaged implementation edits.
2. Compare `origin/main..HEAD` live source delta, not only commit history.
3. Update baseline hashes and file/commit classifications in this folder.
4. Record any upstream-absorbed feature as upstream-owned and remove obsolete fork
   patches deliberately.
5. Commit only when explicitly authorized; push the fork only when requested.
