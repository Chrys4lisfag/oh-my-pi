# Live fork delta manifest

Latest integration: fork base `48bee84752`, upstream `62f4f7cccf` (v18.14.2),
2,010 incoming commits. Older sections retain historical checkpoints; current
code and behavioral verification take precedence over their patch shapes.

### Merge-sensitive seams (v18.14.2)

- Keep upstream shared OAuth usage policy and paid-overage rotation alongside
  explicit priority, disabled routing, account identity and reclaim semantics.
- Preserve no-log checks after request hooks alongside replay metadata stripping.
- Discovery cache namespaces advance with upstream reasoning aliases while
  retaining custom endpoint/auth/TLS identity and missing-only Kimi limits.
- Restore the explicit external-editor history handoff after merging TUI changes;
  apply it to upstream's new `/local` and Alt+G file-editor path too.
- Mandatory runtime/build floor is Bun 1.4.4. Generate export-viewer metadata
  with that toolchain; its bytes differ from the former Bun 1.3 build.

### Relay control alongside managed Chromium

- Explicit/configured relay opens control the user's browser. Managed opens
  alone force headed/global/persistent flags and invoke managed window helpers.
- Relay targets listed by `browser.targets` can be adopted without navigation;
  `app.relay:false` opts out, and explicit relay requests fail if the environment
  disables them. Never silently replace failed relay control with a fresh profile.
- Borrowed pages detach on close; owned relay tabs close normally. Preserve
  relay background-tab semantics rather than invoking managed-window activation.
- Verify public-open relay detach/isolation suites, both Eval facades, and
  managed global-state/open-options/lease regressions.

### Post-merge selected-message mutation

- `session-edit-codec.ts` exposes readable Markdown / strict multipart YAML while
  retaining opaque attachments. `session-message-delete.ts` plans deletion and
  linked tool-call/result changes before confirmation.
- Preserve AgentSession edit/delete snapshot guards, mutation admission barriers,
  advisor resets and provider replay/signature invalidation.
- Keep SessionManager `rewriteEntryAtomically(..., guardJournal)` and
  `deleteMessagesAtomically`: guarded publication, failure rollback, retained-child
  reparenting, `activeLeafId` repair, index rebuilding and persisted active leaf.
- Tree AND default double-Escape rewind selectors expose `onEdit` / `onDelete`;
  Ctrl+G edits externally, `app.message.delete` defaults to Ctrl+Delete and asks
  for confirmation. Reopen selected/filter state and refresh the base transcript.
- Verify `agent-session-message-edit.test.ts`, `agent-session-message-delete.test.ts`,
  `session/session-edit-codec.test.ts`, `selector-controller-message-edit.test.ts`,
  input-controller routing and both native selector suites. See the checklist's
  selected-message section for commands and required runtime smoke.

### Post-merge local message packing

- `/compact-merge [target]` combines cloned-prefix shake with local text packing.
  Preserve `compact-merge.ts` / `compact-merge-types.ts`, guarded atomic append,
  recovery artifacts and original journal entries. Recent complete turns/media
  and tool pairing remain protected; unrecoverable archives are refused.
- Preserve explicit message-count error detection and guidance without changing
  provider fallback ownership. Register the command in both lifecycle dispatch
  and print-mode local-command allowlist.
- Local merge uses the standard post-commit maintenance lifecycle, including
  atomic eval-state snapshots, try-shake/native-failure resets and extension
  events. Do not reintroduce a partial hand-written cache-reset sequence.
- Replacement compaction must consume the preceding packed history as input,
  then retire its `compactMergeArchive` output metadata so a fresh summary or
  native replay wins. Keep archives on genuine `/compact-merge` entries and
  retain historical records for recovery; never strip them globally at load.
Preserve nativePrefix replay anchoring across packing: keep opaque native state
separate from packed turns and protect leading Anthropic assistant/tool groups.
Replacement compaction consumes both regions, retires inherited native keys,
and preserves fresh hook payloads. Core prepareCompaction must retain the packed
tail and allow immediate replacement. Do not restore the blanket remote refusal.
Survival check: search nativePrefix in compact-merge.ts, compact-merge-archive.ts,
session-context.ts, session-maintenance.ts and packages/agent/src/compaction/compaction.ts.

- Verify planner, recovery and slash-command compact-merge suites plus a real
  local wire-count/reopen smoke, never a live inference request.

### Post-merge explicit Snapcompact removal

- `/shake snapcompact-images` strips stored frame archives and reader variants,
  preserving text edges and full recovery artifacts without an LLM call.
- Keep `drop-snapcompact-images.ts`, guarded session rewrite, frame byte recovery,
  rollback and post-removal reader guards. Do not silently broaden it to user
  attachments or packed source images; do not recreate frames on model switch.
- Verify the agent-session and slash-command drop-snapcompact-images suites.

### Merge-sensitive seams (v18.12.6)

- Preserve `inferenceBaseUrl` while adopting advertised reasoning ladders in custom discovery.
- Keep startup fallback's original selector durable; record deferred-pattern roles only
  without a competing startup restoration state.
- Named subagent roles never inherit the default chain. Empty role/model chains stay
  authoritative even when a named role shares the default model.
- Header streaming uses upstream's manual remaining-byte cap plus the fork's
  delimiter-free exhausted-record guard.
- Browser target close now confirms target destruction within the caller's budget;
  preserve global persistent disconnect semantics and adapt CDP test fixtures.
- Retain visible global browser policy and provider-qualified fallback error history.
- Kimi K3.1 Pro/Highspeed metadata-poor discovery uses missing-only 1048576-token
  context/output fallbacks and `reasoning-effort-capable` to materialize mandatory
  low/high/max thinking. Keep explicit smaller host limits; never widen older K3
  or K3-256K through this rule. Current and legacy cache namespaces advance
  together (currently context-v6 / bare-context-v7), preventing stale metadata.


### Contracts upstream has absorbed (do not reapply)

- Tokenizer unknown-encoding fallback: upstream `countTokensNat` catches the
  stale-addon rejection and reports `exact: false`, so the fork's injected
  `NativeTokenCounter` and `isUnsupportedNativeEncodingError` are retired.
  Strict mode now degrades to the byte bound instead of throwing.
- Venice Qwen `enable_thinking` carve-out: `resolveModelPolicy` (compat/resolve)
  owns host-keyed thinking dialects; `buildOpenAICompat` no longer exists.

### Merge-sensitive seams (v18.1.11)

- `Settings.#saveNow` gained upstream's generation-tracked mutation apply and a
  `shouldWrite` gate. Every fork profile mutation (item write/delete, live-field
  delta, rename success AND failed active rename, activation, durable projection
  change) MUST set `shouldWrite`; the watcher fingerprint is refreshed only when
  a write actually happened, and `#global` is never replaced by the merged
  durable snapshot.
- `discovery.baseUrl`/`discovery.auth` compose with upstream `discovery.injectV1`:
  the discovery source URL is fork-selected, then `injectV1` decides `/v1`
  injection, and the cache namespace carries endpoint, auth, and bare suffixes.
- `ModelResolutionResult` carries fork `fetched` alongside upstream
  `source`/`updatedAt`; discovery state keeps `attemptedAt` next to `source`.
- `ModelRegistry.#refreshDiscovered` tail: upstream's `#withCatalogMetrics`
  wraps the projection, and the fork's `#emitModelsUpdated()` must still fire
  after it — the advisor retry for late dynamic providers depends on that
  notification.
- `packages/ai/src/index.ts` no longer barrel-exports `utils/retry`
  (deleted upstream) or `utils/retry-after` (internal to `oneshot-retry`); the
  fork had both and neither is imported from the package root.
- `SessionMaintenance` field/method blocks are append-only seams: upstream's
  `#incompleteRecoveryAttempts` / `resetForNewPrompt` land next to the fork's
  try-shake checkpoint state and `#reanchorTryShakeCheckpoint`. A `@both`-style
  union must re-add the closing brace of whichever method the marker split.
- `Model`/`ModelSpec` carry fork `tls?: { rejectUnauthorized?: boolean }` next to
  upstream `transport`. Every seam that propagates `transport` (both
  `mergeDiscoveredModel` branches, `#applyProviderTransportOverride`, the
  `Pick<ProviderOverride, …>` unions, `DiscoveryProviderConfig`, the
  `discoverableProviders.push({…})` record) must carry `tls` beside it — dropping
  one silently reverts the provider to verified TLS after a catalog refresh.
- `noteRetryFallbackCooldown` and the credential usage-limit path both pass
  `settings.get("retry.quotaCooldownMs")` into `calculateRateLimitBackoffMs`; the
  `CONCURRENT_LIMIT`/`RATE_LIMIT_EXCEEDED` call site deliberately does not.
  Upstream's signature is `(reason)` — the fork adds an optional second argument.
- `retryFallbackChainKeys` filters a STALE pin: the pinned key is kept only when
  `pinnedRole === current`, the failing model has no chain of its own, or
  `retryFallbackChainContainsSelector(...)` reports membership. Upstream's shape
  is the unconditional `[pinned, current]`, so a pick-a-side resolution restores
  the defect where a leftover chain outranks the failing model's own mapping.
  The membership helper must NOT be reimplemented over
  `getRetryFallbackEffectiveChain`: a wildcard key synthesizes the active model
  as its own primary, so every model would test as a member.
- `packages/ai/src/utils/transport-fetch.ts` is upstream's single inference fetch
  (v18.1.11 pulled UA/CA/proxy/request-debug out of the `stream.ts` entrypoints
  into `transportFetch`, stamped idempotent). The fork's TLS opt-in lives INSIDE
  that chain — `if (model.tls?.rejectUnauthorized === false) init =
  withInsecureTlsInit(init)` after the CA bundle, before the proxy. Do not
  restore a `withModelTls` wrapper at the entrypoints: `streamSimple` re-enters
  `stream`, so a second wrapper layers per re-entry.
- `#inspectImageModeOverride` and the `/vision` session override were deleted
  upstream; the neighbouring fork field `#tryShakeEnabled` must survive that
  same declaration block.
- Compaction takes `remoteSystemPrompt?: string[]`, not the older joined
  `remoteInstructions` string.

## Fork commit ledger

| Commit      | Status             | Purpose                                                                                                                    |
| ----------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `f26026115` | active, mixed seed | Ported profiles base, Gemini tool fixes, rate-limit policy, retry helper, editor wait, EPIPE, prompt helper, local ignores |
| `8d902d057` | active             | Completed `/profiles` context/delegate wiring                                                                              |
| `e7c9127de` | merge repair only  | Import/conflict repair; no independent contract                                                                            |
| `43bdd1748` | active, profiles   | Set profile cycle default binding to `alt+c`                                                                               |
| `2ddceb26b` | generated-only     | Added stale generated docs index; do not manually reapply                                                                  |
| `5c67adb47` | active             | Propagate runtime advisor enabled state into settings used by subagents                                                    |
| `628a49394` | active             | Keep live advisor runtime synchronized with profiles and late model discovery                                              |
| `33c307bd5` | active             | Raise Anthropic overload backoff cap to 30 seconds                                                                         |
| `087b16dd8` | active             | `/accounts` routing-only account disable system                                                                            |
| `96dfb3bdf` | obsolete           | Repaired legacy bundled config files later deleted upstream; do not restore                                                |
| `9e94e73df` | active             | Treat Codex `k12` as a paid plan                                                                                           |
| `d410d0965` | active             | Classify Codex safety refusals and tag failed OAuth account                                                                |
| `121cbbe40` | active             | Configurable Hindsight reflect timeout; pin recall/reflect top-level                                                       |
| `32b11c08c` | active             | Venice Qwen thinking and per-model tool support                                                                            |
| `68f30cc56` | active             | Merge profile items per key across concurrent processes                                                                    |
| `5708cb1cc` | active, policy     | Default unconfigured native-capable GPT/Codex auto-maintenance to remote-first context-full compaction                     |
| `696bd711d` | active             | Advisor source provenance and restart-safe per-tool successful/attempted telemetry                                         |
| `c0d3a3b572` | active, runtime     | Model discovery/cache recovery, profile-bound sessions, advisor/status consistency, tokenizer fallback, try-shake/compact reminder |
| `5546fc43d7` | active, runtime     | Compaction rotates models on spend caps/transients, `retry.fallbackChains` as compaction candidates, budget wording as usage limit, hub reorder-key hint |
| `fd1710f3e4` | active, runtime     | Immutable terminal profile identity with session-header snapshots, single-apply profile switching, live-block status messages, reasoned fallback notices, re-anchored try-shake ladder |
| `006b6c9b56` | active, runtime     | Per-provider `tls.rejectUnauthorized` opt-in, sync content-fingerprint-gated `models.yml` reload (same-mtime safe), zero-model cache gate with `online` hub hydration, hub reorder-key hint text |
| `ae16aa41fc` | active, runtime     | `retry.quotaCooldownMs` for selector and credential quota cooldowns, advisor quarantine consults the fallback chain |
| `0fbdee8dd6` | active, runtime     | `--no-mcp` launch flag, `busy_timeout`-before-WAL repair in two SQLite stores, browser-relay archiver fallback chain |
| Source checkpoint (2026-09-21) | active, UI/runtime | Per-account `/usage`, Vercel DeepSeek effort precedence, and primary restore gated by 12 minutes plus fallback success or chain exhaustion |
| Uncommitted | active, UI | All-models F5 background provider refresh, four-worker bound, incremental counts, failure isolation and disposal safety |

`PI_MCP_TIMING` is a live fork delta carried through merge commit history (reference
`9a8062a7f`), so it does not appear in the non-merge ledger above.

## Active source map

### Primary fallback restoration

- `packages/coding-agent/src/session/turn-recovery.ts`
- `packages/coding-agent/src/session/retry-fallback-chains.ts`
  - restore only after twelve minutes and fallback success or chain exhaustion;
    still honor suppression/never/pinned, and prevent wrap-around bypass
- `packages/coding-agent/test/turn-recovery-replay-unsafe.test.ts`
- `packages/coding-agent/test/agent-session-retry-fallback.test.ts`

### Provider/authentication

- `packages/ai/src/auth-storage.ts`
  - `/accounts` routing flags and selection filters
  - Codex paid-plan token `k12`
- `packages/ai/src/error/rate-limit.ts`
  - excludes Google `resource_exhausted` from credential usage caps
  - `calculateRateLimitBackoffMs(reason, quotaCooldownMs?)` — the optional
    override drives the quota class and the conservative default arm only
- `packages/ai/src/utils/transport-fetch.ts`
  - `transportFetch` applies `model.tls` via `withInsecureTlsInit`, after the CA
    bundle and before the proxy. This is the ONE inference fetch (v18.1.11
    centralized UA/CA/proxy/request-debug here), so the fork no longer wraps at
    the `stream.ts` entrypoints
- `packages/utils/src/tls-fetch.ts`
  - `withInsecureTlsInit` (init form, used by `transportFetch`) and
    `wrapFetchForInsecureTls` (fetch-wrapper form, used by registry discovery),
    both beside the `NODE_EXTRA_CA_CERTS` shim; caller `tls` fields win over the
    injected `rejectUnauthorized`
- `packages/ai/src/utils/request-body-policy.ts`
  - fail-closed configured `no-log:true` assertion after payload interceptors
    and again at central serialized-fetch boundary for every API
- `packages/ai/src/providers/openai-completions.ts`
- `packages/ai/src/providers/openai-responses.ts`
- `packages/ai/src/providers/anthropic.ts`
  - Chat, Responses, and Anthropic propagate configured `extraBody`; the
    central transport guard blocks unsupported/future serializers that omit it
- `packages/catalog/src/types.ts`
  - `Model.tls` opt-in
- `packages/catalog/src/model-manager.ts`
  - `cacheCanServeModels` — an empty cache row serves nothing without a static catalog
- `packages/ai/src/index.ts`
  - exports retry-after utilities
- `packages/ai/src/providers/anthropic-client.ts`
  - 30-second overload backoff cap
- `packages/ai/src/providers/google-shared.ts`
  - tool-call nudge on final system instruction
- `packages/ai/src/providers/openai-codex-responses.ts`
  - safety-filter classification
- `packages/ai/src/utils/retry-after.ts`
  - dormant incremental schedule helper plus current upstream retry-after code
- `packages/catalog/src/compat/openai.ts`
  - Venice Qwen uses OpenAI thinking format
- `packages/catalog/src/hosts.ts`
  - Venice host classification
- `packages/catalog/src/provider-models/openai-compat.ts`
  - Venice discovery maps unsupported function calling to `supportsTools: false`

`packages/ai/src/providers/google-gemini-cli.ts` differs only by explanatory comments
at this baseline; it is not a separate fork behavior.

### Session profile identity and model-state consistency

Session headers record profile name plus the last model/thinking snapshot. Startup
resume and in-process session switching bind that identity before model restoration;
missing/malformed definitions recover from the header. Disk active markers, root
projections, reloads, unrelated saves, deletion, invalid models, and late discovery
never change a running terminal's identity. Only explicit local add/switch/cycle/rename
does; same-name model/thinking edits still synchronize. Prompt preflight and the
status-line model segment share configured-default availability only for the blocking
`[unavailable]` state; otherwise the footer renders the live runtime model.

- `packages/coding-agent/src/session/session-entries.ts`
  - `profile` plus `profileSnapshot` on `SessionHeader`
- `packages/coding-agent/src/session/session-manager.ts`
  - name/snapshot identity stamping across new, fork, open, and switch
- `packages/coding-agent/src/session/agent-session-types.ts`
  - terminal-local profile binding state
- `packages/coding-agent/src/session/agent-session.ts`
  - resume/switch binding, snapshot persistence, `getConfiguredDefaultModelState`
- `packages/coding-agent/src/modes/components/status-line/segments.ts`
  - live role-runtime display plus configured-default unavailable marker
- `packages/coding-agent/src/modes/controllers/input-controller.ts`
  - profile cycle rebinding

### Profiles/advisor

- `packages/coding-agent/src/advisor/config.ts`
  - runtime-only winning `WATCHDOG` source provenance
- `packages/coding-agent/src/advisor/memory-reminder.ts`
  - memory-advisor classification, retrieval cadence, injection counter, and reminder formatting
- `packages/coding-agent/src/advisor/transcript-recorder.ts`
  - append-only advisor transcript replay for restart-safe tool counters
- `packages/coding-agent/src/modes/components/advisor-config.ts`
  - intersects session-scoped picker models with live canonical registry models
- `packages/coding-agent/src/config/keybindings.ts`
- `packages/coding-agent/src/config/model-registry.ts`
  - isolates authenticated and anonymous discovery cache identities
- `packages/coding-agent/src/config/model-discovery.ts`
  - separate `discovery.baseUrl` transport from provider inference `baseUrl`
  - supports `discovery.auth: none` without changing inference authentication
- `packages/coding-agent/src/config/models-config-schema-bundle.ts`
  - validates discovery URL and authentication overrides
- `packages/coding-agent/src/config/profiles.ts`
- `packages/coding-agent/src/config/settings-schema.ts`
- `packages/coding-agent/src/config/settings.ts`
- `packages/coding-agent/src/modes/controllers/command-controller.ts`
- `packages/tui/src/overlays/usage-dashboard.ts`
  - multi-account providers open Accounts view; `a` accounts, `o` overview, Enter classic details
  - per-report identity/plan, independent quota percentages and reset times; no additional provider requests
- `packages/tui/test/usage-dashboard.test.ts`
  - distinct account limits remain visible instead of their average; view navigation stays available
- `packages/coding-agent/src/modes/controllers/selector-controller.ts`
  - applies live Memory Advisor reminder-interval changes by rebuilding advisors
  - refreshes the model registry before opening `/advisor configure`
- `packages/coding-agent/src/main.ts`
  - keeps protocol-host advisor reminder cadence at the neutral schema default
- `packages/coding-agent/src/sdk.ts`
  - restores persisted advisor tool totals before session construction
- `packages/coding-agent/src/modes/controllers/input-controller.ts`
- `packages/coding-agent/src/modes/interactive-mode.ts`
- `packages/coding-agent/src/modes/types.ts`
- `packages/coding-agent/src/session/agent-session.ts`
- `packages/coding-agent/src/session/agent-session-types.ts`
- `packages/coding-agent/src/session/session-advisors.ts`
  - per-advisor successful/attempted accounting, memory-reminder injection telemetry,
    and status formatting
- `packages/coding-agent/src/slash-commands/builtin-registry.ts`

`agent-session.ts` is shared with Codex refusal/account attribution and advisor
subagent inheritance. Preserve all domains when resolving its conflicts.

### Account manager UI

- `packages/coding-agent/src/modes/components/account-manager-selector.ts`
- `packages/coding-agent/src/modes/components/oauth-selector.ts`
- `packages/coding-agent/src/modes/controllers/selector-controller.ts`
- `packages/coding-agent/src/modes/interactive-mode.ts`
- `packages/coding-agent/src/modes/types.ts`
- `packages/coding-agent/src/slash-commands/builtin-registry.ts`
- `packages/coding-agent/src/slash-commands/helpers/logout.ts`

### Memory/runtime/platform

- `packages/coding-agent/src/hindsight/client.ts`
- `packages/coding-agent/src/hindsight/config.ts`
- `packages/coding-agent/src/mcp/manager.ts`
- `packages/coding-agent/src/session/agent-session.ts`
  - settings-backed try-shake toggle; only checkpoint marks reset at a session boundary
- `packages/coding-agent/src/session/session-maintenance.ts`
  - fork-only automatic action selection plus one-shot try-shake preflight; upstream owns remote transport and lifecycle
- `packages/coding-agent/src/slash-commands/builtin-lifecycle.ts`
  - persisted `/tryshake on|off|status|step <tokens>` command
- `packages/coding-agent/src/tools/memory-reflect.ts`
- `packages/coding-agent/src/tools/xdev.ts`
- `packages/coding-agent/src/utils/external-editor.ts`
- `packages/coding-agent/src/utils/tool-choice.ts`
- `packages/utils/src/fs-error.ts`
- `packages/utils/src/postmortem.ts`
- `packages/utils/src/prompt.ts`
- `packages/coding-agent/src/tools/browser/launch.ts`
  - keeps Puppeteer's `--enable-automation` default on Windows so Chrome opens CDP
    instead of exiting cleanly during default headless launch

### Regression tests and fixture compatibility

- `packages/ai/src/providers/__tests__/openai-codex-error.test.ts`
- `packages/ai/test/auth-storage-codex-selection.test.ts`
- `packages/catalog/test/venice-qwen-thinking.test.ts`
- `packages/catalog/test/venice-tool-support.test.ts`
- `packages/coding-agent/test/agent-session-advisor-model-sync.test.ts`
- `packages/coding-agent/test/advisor/config.test.ts`
- `packages/coding-agent/test/advisor/transcript-recorder.test.ts`
- `packages/coding-agent/test/advisor-toggle.test.ts`
- `packages/coding-agent/test/modes/controllers/advisor-status-command.test.ts`
- `packages/coding-agent/test/build-named-tool-choice.test.ts`
- `packages/coding-agent/test/model-registry-models-updated.test.ts`
- `packages/coding-agent/test/profiles-multi-instance.test.ts`
- `packages/coding-agent/test/profiles.test.ts`
- `packages/coding-agent/test/hindsight-bank.test.ts`
- `packages/coding-agent/test/session-maintenance-compaction-action.test.ts`
- `packages/coding-agent/test/shake.test.ts`
- `packages/coding-agent/test/slash-commands/tryshake.test.ts`
- `packages/coding-agent/examples/extensions/compact-reminder.ts`
  - tracked source for installed `/try-compact` / `/compact-remind` extension
- `packages/coding-agent/test/extensions/compact-reminder.test.ts`
- `packages/coding-agent/test/memory-tools.test.ts`
- `packages/coding-agent/test/tools/browser-launch.test.ts`
- `packages/coding-agent/test/tools/browser-tab-evaluate.test.ts`

`hindsight-bank.test.ts` and `memory-tools.test.ts` contain required
`HindsightConfig.reflectTimeoutMs` fixture fields but do not directly test timeout
behavior.

## Metadata, generated output, and optional policy

These can appear in the live file diff without defining a reapplication contract:

- `.gitignore` — local artifact policy; review rather than blindly copy
- `packages/ai/CHANGELOG.md`
- `packages/catalog/CHANGELOG.md`
- `packages/coding-agent/CHANGELOG.md`
- `packages/coding-agent/src/internal-urls/docs-index.generated.ts` — generated,
  regenerate from current sources

Do not use changelog or generated-file presence as a survival signal.

## Known test gaps

No focused contract test currently protects:

- Gemini system-instruction nudge insertion/idempotence;
- `/accounts` selection filtering, cache persistence, all-disabled fallback, or UI;
- Hindsight reflect setting/env/client timeout behavior;
- recall/reflect top-level xdev pinning;
- Anthropic 30-second cap;
- GUI editor wait-flag injection;
- `PI_MCP_TIMING` table;
- `jsonStringify` frontmatter escaping;
- advisor enabled-state inheritance by spawned subagents.

Treat these as manual merge-review requirements until tests are added.

## Refresh commands

Run after fetching and merging upstream:

```sh
git log --no-merges --reverse --oneline origin/main..HEAD
git diff --name-status origin/main..HEAD
git diff --stat origin/main..HEAD
git diff origin/main..HEAD -- \
  packages/ai/src \
  packages/catalog/src \
  packages/coding-agent/src \
  packages/utils/src
```

Then update baseline hashes, commit ledger status, source map, and coverage gaps. A
fork commit can remain in history while its implementation is silently lost or
superseded; inspect the live diff and current symbols.
