# Browser Eval prelude

The Eval `browser` facade opens, reuses, scripts, and closes named tabs in visible managed Chromium or the user's relay-connected Chrome. Managed opens enforce `headed: true`, `globalState: true`, and `persist: true`, including omitted or false flags. Relay opens retain the user's actual browser profile. Use [`read`](./read.md) for static URLs; use `browser` for authenticated state, JavaScript execution, or interaction.

## Source

- Host facade: `packages/coding-agent/src/tools/browser.ts`
- JavaScript/Python facades: `packages/coding-agent/src/tools/browser/prelude.{js,py}`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/browser.md`
- Model-facing core, sent as a hidden message after first use: `packages/coding-agent/src/prompts/tools/browser-core.md`
- Tab lifecycle: `packages/coding-agent/src/tools/browser/tab-supervisor.ts`
- Browser worker and inner tab API: `packages/coding-agent/src/tools/browser/tab-worker.ts`
- Browser registry and launch modes: `packages/coding-agent/src/tools/browser/{registry,launch,attach}.ts`
- Relay: `packages/coding-agent/src/tools/browser/relay/`
- Cmux backend: `packages/coding-agent/src/tools/browser/cmux/`
- Tern backend: `packages/coding-agent/src/tools/browser/tern/`
- WebKit backend (host process, discovery): `packages/coding-agent/src/tools/browser/webkit/`
- Public helper types and options: the `TabApi` interface in `packages/coding-agent/src/tools/browser/tab-worker.ts`
- Browser settings: `packages/coding-agent/src/tools/browser/settings.ts`

The prelude exists only while Eval and `browser.enabled` are enabled (`browser.enabled` defaults to `true`). It is not an AgentTool. With it turned off, mentioning `@browser` (or picking **Browser** under `@int:`) inserts `help://eval/browser`; sending that prompt turns the browser on for the session without writing config.
All browser host operations request exec-tier approval, including inspection helpers.

`/browser` reports the enforced policy; it no longer toggles hidden mode. Saved `browser.headless` values remain readable but do not affect agent opens.
After a conversation first calls the browser prelude, the session sends a short core of the browser guide as a hidden typed message at its next delivery point: after the tool batch or alongside a background job's result. The `firstCallDocumentation` property supplies the core; the Eval description keeps its one-line browser entry, and the full guide stays readable at `help://eval/browser`. Every helper, option and parameter the core names must also appear in the full guide (`packages/coding-agent/test/tools/browser-prelude-documentation.test.ts`).

Only typed guide messages count as delivery. A compaction, rewind or shake that drops or shortens the guide sends it again at the next delivery point; a resumed session retaining the whole guide does not repeat it. A new conversation starts with no guide owed until it calls the prelude.

The guide never enters Eval stdout, output sinks, artifact spilling or Spotlight shaping. Page and script text cannot claim delivery or bypass output limits by imitating a guide.

Advisors lack this hidden-message channel and keep reading the full topic before first use. Safety rules that govern the first browser action, including Linux X11 focus, borrowed-session navigation and page-integrity rules, stay in pre-call guidance rather than the delayed guide.

Sessions without `read` already inline the full documentation and receive no separate first-call guide.

## JavaScript API

```js
const tab = await browser.open({
	name: "main",
	url: "https://example.com",
	wait_until: "load",
});

const observation = await tab.observe();
await tab.id(observation.elements[0].id).click();
const title = await tab.title();

const length = await tab.run(async ({ tab }, suffix) => ((await tab.title()) + suffix).length, {
	args: ["!"],
	timeout: 30,
});

await tab.close();
```

- `browser.open(options?) -> Promise<BrowserTab>` opens or reuses a named tab and returns its handle. Its text is one line naming the tab and its browser, the page it landed on when that differs from the requested `url` (or none was given), and the page title, followed by any notices.
- `browser.tab(name = "main") -> BrowserTab` creates a proxy for that name; it does not open a tab or check that one exists.
- `browser.tabs() -> Promise<ManagedTabInfo[]>` lists live managed tabs with `name`, `url`, `title`, `targetId`, `kind`, and `persist`.
- `browser.targets({ app?, timeout? })` inspects the user's Tern or relay pages without opening or adopting them; relay targets can be passed to `open`, while Tern targets remain inspection-only under the managed-browser policy.
- `browser.close({ name?, all?, kill?, timeout? }) -> Promise<void>` releases one or all managed tabs.
- `tab.close({ kill?, timeout? }) -> Promise<void>` releases that handle's tab.

`close` and `run` resolve `timeout` like `open`: seconds, default 30, capped by positive `tools.maxTimeout`, then clamped to 1–300. A `run` without `timeout`, and every direct helper call (`tab.evaluate(…)`, `tab.click(…)`, …), defaults instead to the Eval cell's `timeout` when that is longer (300 for a cell with `timeout: 0`): the cell's own timer is suspended while a browser call runs. `waitFor*` helpers take `timeout` in milliseconds and cannot outlast the enclosing call's `timeout`.

On Chromium tabs, a call that runs out of time fails and omp tries for up to 5 seconds to reattach the tab to a new worker without reloading its page, which resets the tab state set since it was opened (routes, emulation, init scripts, element ids, run globals). A worker that does not stop within 750 ms of the deadline or cancellation is released with its tab. Cancellation stays active during recovery and also stops a stalled replacement worker.

### Open options

| Option                | Contract                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | Managed-tab name; default `"main"`.                                                                                                                                                                                                                                                                                                                                                       |
| `url`                 | Navigate the opened or reused tab to this URL. On Chromium-backed tabs, a navigation that outlasts `timeout` throws an error naming the tab and keeps it on what loaded; reach it with `browser.tab(name)`. A navigation that fails outright (refused connection, blocked domain, certificate error) or an open that is cancelled closes a tab the open created; a reused tab stays open. |
| `app`                 | Managed opens accept empty options or `relay: false` / `tern: false`; explicit `"webkit"` selects omp WebKit. Relay opens accept `relay: true` (or `"relay"`) and `target` from `browser.targets`; configured relay also accepts `target`. Other external backends remain inspection-only.                                                                                                                                                       |
| `viewport`            | `{ width, height, scale? }`; `scale` becomes the device scale factor.                                                                                                                                                                                                                                                                                                                     |
| `wait_until`          | `"load"`, `"domcontentloaded"`, `"networkidle0"`, or `"networkidle2"`.                                                                                                                                                                                                                                                                                                                    |
| `dialogs`             | `"accept"` or `"dismiss"` automatic policy. Without one, alerts and beforeunload prompts are accepted; confirms and prompts remain pending. On Chromium and WebKit tabs a pending one stops the page's script, so a call that needs it (a read, an action, `evaluate`, a wait on page content, a screenshot) fails at once naming the dialog until `handleDialog` answers it; a click or key press that opens one returns. |
| `allowed_domains`     | Exact hostnames or `*.example.com` patterns (including the bare domain). The network manager aborts intercepted HTTP(S)/WS(S) requests to other hosts; an empty list leaves requests unrestricted. This is not a sandbox.                                                                                                                                                                 |
| `init_scripts`        | Document-start JavaScript sources or cwd-relative source-file paths.                                                                                                                                                                                                                                                                                                                      |
| `downloads`           | Absolute or cwd-relative directory; defaults to a temporary folder per tab. Managed Chromium tabs keep separate folders while sharing a browser, including iframe downloads. A download no tab tracks keeps Chromium's GUID file name. The relay refuses this option because it cannot choose Chrome's folder; it tracks downloads from open and reports where Chrome saved them.         |
| `user_agent`          | Per-tab user-agent override.                                                                                                                                                                                                                                                                                                                                                              |
| `insecure` | Ignore invalid HTTPS certificates for the tab. Refused through the relay, whose extension debugger API exposes no CDP Security domain.                                                                                                                                                                                                                                                    |
| `allow_file_access`   | `true` is rejected because this process-level launch flag is incompatible with the shared global profile.                                                                                                                                                                                                                                                                                 |
| `headed`              | Managed opens always normalize to `true`; each open/reuse activates the tab and restores a minimized window. Relay visibility belongs to the existing browser.                                                                                                                                                                                                                            |
| `globalState`         | Managed opens always normalize to `true`. Relay uses the user's actual profile, not OMP's profile; this flag does not migrate or copy state.                                                                                                                                                                                                                                              |
| `persist`             | Managed opens always normalize to `true` and survive session/process disposal. Relay defaults to `false`; `true` leaves a page omp opened in the user's Chrome after owner disposal. Only its owner changes it on reuse. Borrowed pages always detach rather than close.                                                                                                                  |
| `timeout`             | Seconds; default 30, capped by positive `tools.maxTimeout`, then clamped to 1–300. First-use Chromium installation is outside the open deadline. An open that runs out names the step it stalled in: launching or connecting to the browser, closing a tab to reopen it, opening the tab, or showing the tab.                                                                             |

If Chrome detaches the relay during an open's navigation and omp reattaches to the same page, the open returns that tab with a recovery notice instead of closing it. Check its current page before repeating the navigation; reattachment does not reload it or retry input that may already have landed.
If reattachment uses up the budget before navigation starts, the open still fails but keeps the recovered tab available through `browser.tab(name)`.

Reopening with init scripts, a download directory, a user-agent override, or `insecure: true` recycles an existing tab so those worker-init options can take effect.

### Direct tab helpers

Direct helpers cross the host bridge and return real structured values. The complete option types are in the `TabApi` interface in `browser/tab-worker.ts`.

- Navigation: `url`, `title`, `goto`, `back`, `forward`, `reload`, `pushState` (SPA navigation without a document load).
- Inspection: `observe({ includeAll?, viewportOnly?, selector?, compact? })`, `ariaSnapshot(selector?, { depth?, boxes?, interactive?, compact?, urls?, diff? })` (also as `tab.snapshot` in Eval code), `a11y`, `screenshot`, `diffScreenshot`, `pdf`, `extract(format?, { format?, selector?, outline?, filter? })` (`format` is `"markdown"`, the default, or `"text"`; a positional format wins over the options' `format`, and an options object alone, `extract({ format?, selector?, outline?, filter? })`, works too), `text`, `html`, `value`, `attr`, `count`, `box`, `styles`, `isVisible`, `isEnabled`, `isChecked`.
- Interaction: `click`, `dblclick`, `hover`, `focus`, `check`, `uncheck`, `type`, `fill`, `press`, `keyDown`, `keyUp`, `mouseMove`, `mouseDown`, `mouseUp`, `clickAt`, `wheel`, `scroll`, `drag`, `highlight`, `scrollIntoView`, `select`, `uploadFile`. `click(selector, { button?, count? })`, on a tab or a frame, presses another mouse button or clicks more than once, like `BrowserElement.click` below. `clickAt(x, y, { button?, count?, css? })`, `mouseMove(x, y, { steps?, css? })` and `drag` `{ x, y, css? }` points take positions as read off the tab's latest viewport screenshot: viewport CSS pixels, unless that screenshot was scaled (see the capture text below).
- Waiting: `waitFor(selector, { timeout? })`, `waitForSelector(selector, { timeout?, state?: "attached" | "detached" | "visible" | "hidden", visible?: boolean, hidden?: boolean })`, `waitForUrl(stringOrRegExp, { timeout? })` (a string the URL contains or a RegExp it matches; anything else, a predicate function included, throws), `waitForText(text, { timeout?, selector?, exact? })`. On Chromium-backed tabs and their frames, unknown waitForSelector options or values fail immediately; conflicting state and visible/hidden options, or setting both visible and hidden to true, are rejected. Tern and cmux do not read `state` yet and ignore options they do not know: Tern honors `visible`/`hidden`, cmux only `timeout`.
- Frames: `frames()` lists the frame tree; `frame(selectorOrNameOrUrl)` returns a scoped proxy with `click`, `fill`, `type`, `press`, `text`, `html`, `value`, `attr`, `count`, `isVisible`, `ariaSnapshot`, `evaluate`, `waitFor`, `waitForSelector`, and `screenshot`. A string that is no `<iframe>` selector and no frame's exact name or URL picks the one child frame whose URL contains it, or, with a `*`, matches it as a glob (`*` within a path segment, `**` across, and a `*` at either end spans `/` too); several matches or none throw, listing the child frames. On WebKit and Tern a cross-origin frame's live URL cannot be read, so it matches by its `src` resolved to an absolute URL.
- Dialogs: `dialog`, `handleDialog`, `setDialogs`.
- Native windows (macOS, visible managed browsers, spawned Chromium browsers and a loopback relay): when a call raises a window over its tab that no page call can reach (a `<select>` menu or colour/date picker, a print, save, sign-in, passkey or permission sheet or bubble), its result says so with the window's id: `computer.window(id)` when the computer tool lists it, else a pointer to `computer.screenshot()`. Only new windows the tab's own browser draws over the tab's window count, and only while the browser's tab list shows the tab in front of that window; the page itself cannot say, since omp focus-emulates the tabs it drives. The relay's list marks the extension's active tab. Chrome's `/json/list` ranks tabs by when each was last shown, or by creation while never shown, so the tab must be listed first in its window and, unless alone there, known to have been shown: opened in front, as managed browsers open every tab; its page reporting the place of one browser window away from the screen origin, which a page learns only when shown; or seen overtaking a tab of its window. Nothing is named when that list cannot be read, or while a tab opened in the background of the tab's window ranks first. A spawned Chromium opens its tab in the background, so its windows are named once the user has shown it, or, for a window at the screen origin, once one call has seen another tab of that window in front and a later one the agent's tab again. Geometry is read in an isolated world, and the browser's pid (unknown for the relay) restricts the window match to that process. Connected (`app.cdp_url`) browsers, spawned apps that are not Chromium browsers, and remote relays are excluded. A normal window matching a browser page target (such as an OAuth popup) is not a native dialog; when page frames cannot be read, normal-window candidates are suppressed. Ambiguous overlaps, macOS-owned prompts (Touch ID, keychain), and the page's own JavaScript dialogs are not named. A window that shows within 2 s after the call returned is named by the next call. Failed calls carry the same lines; a call when nothing appeared adds nothing.
- Emulation: `emulate`, `devices`.
- Clipboard: `clipboardRead`, `clipboardWrite`, `clipboardCopy`, `clipboardPaste`.
- Storage: `cookies`, `setCookies`, `clearCookies`, `storage`, `setStorage`, `clearStorage`, `saveState`, `loadState`.
- Initialization/downloads: `addInitScript`, `removeInitScript`, `initScripts`, `waitForDownload`, `downloads`. `waitForDownload` holds the tab until a download finishes, so another call on the tab fails as busy while it waits, and on a tab opened without `downloads` a download started before the first wait is not tracked. Start the wait and the step that downloads in one run: `tab.run("const download = tab.waitForDownload(); await tab.click('#export'); return await download;")`. A finished download whose file is not on omp's machine, as with a browser reached through `app.cdp_url` that runs on another one, fails the wait with the path it looked for and is left out of `downloads()`.
- Diagnostics: `console`, `errors`, `clearConsole`, `traceStart`, `traceStop`, `profileStart`, `profileStop`, `metrics`.
- `console({ level?, since?, limit?, clear? })` and `errors({ since?, limit?, clear? })` return `{ entries, nextSeq, dropped }`: `entries` in capture order, `nextSeq` to pass as `since` for later entries, and `dropped` counting entries the bounded buffer evicted. Local and dev pages (`file:`, `data:`, `about:`, `blob:`, `localhost` and `*.localhost`, `*.local`, loopback and private IP addresses) record console messages and uncaught exceptions from load. Public sites record them only after the tab's first `console()` or `errors()` call, since the browser's console recording is visible to page scripts and marks the tab as automated; from then on results carry `captureStartedAt`, the Unix-millisecond time recording began, and nothing earlier was recorded. Failed requests are recorded on every page from the start. Called directly from a JavaScript cell, array methods, `length` and iteration on the result throw a `TypeError` that says to read `.entries`.
- Recording: `recordStart`, `recordStop`, `recordRestart`, `recording`.
- Web Vitals/React: `vitals`, `reactEnable`, `reactTree`, `reactInspect`, `reactRenders`, `reactSuspense`; call `reactEnable` before other `react*` helpers (it installs the hook and reloads).
- Network: `route`, `unroute`, `routes`, `requests`, `request`, `clearRequests`, `harStart`, `harStop`, `allowedDomains`. `requests` and `request` list credential header values (`Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization`) as `[redacted]` on every backend.
- Experimental page tools: `webmcpList`, `webmcpInvoke`, `webmcpEvents`, on Chromium tabs only. They read the tools a page registers with Chrome's native WebMCP through the DevTools `WebMCP` domain, including cross-origin iframes; omp injects no page script for them. Nothing runs until the first call. When Chrome offers the page no WebMCP (Chrome before 147, an insecure context, or a page without the WebMCP origin trial in a Chrome started without `--enable-features=WebMCP`), `webmcpList` returns `status: "unavailable"` with a `reason` naming what enables it, and `webmcpInvoke` throws it; invoking needs Chrome 149 or newer. Page-provided tool metadata and results are untrusted; discovery never authorizes invocation.
- Page execution: `evaluate(fnOrSource, ...args)`. A source string is a page-global expression, not a function body; top-level `return` is invalid. Use a function or an invoked IIFE string when needed.

Direct `waitFor` and `waitForSelector` return booleans for the resolved handle, but timeouts can throw. `tab.id(number)` and `tab.ref("e5")` return `BrowserElement` proxies. They support `click`, `dblclick`, `check`, `uncheck`, `highlight`, `type`, `fill`, `press`, `hover`, `focus`, `select`, `uploadFile`, `scrollIntoView`, `boundingBox`, `isVisible`, `isHidden`, `text`, `html`, `value`, `attr`, `styles`, `isEnabled`, `isChecked`, and `evaluate`. `click({ button, count })` presses another mouse button or clicks more than once; cmux tabs press the left button once and refuse other buttons and counts (use `dblclick()`). A string passed to `BrowserElement.evaluate` is a function expression invoked with the element as its first argument.

On Chromium-backed tabs, a successful hidden/detached wait can return `null` inside `tab.run`, or `false` through the direct helper; timeouts throw. A present invisible element can return a handle with `hidden`, and a frame wait returns `true` on completion. A `role/` selector never matches a hidden element, nor does a `text/` selector that matches only by the text shown (below), so its `detached` wait also completes once the match is hidden.

On Chromium-backed and cmux tabs, `waitForText` finds a string in any case, or tests a `RegExp` with its own flags, in the text of the page or of the first `selector` match. `exact: true` makes a string equal all of that text, case included.

There, a string without `exact` is also found inside an open shadow root, when one element in it shows all of the string and holds no slot or other component. The wait still times out on the label of a component used inside another one (`<x-button>Save changes</x-button>` in a shadow root), on text beside an icon component in the same element, on a string that runs across such a boundary, and on text directly in the root, in a slot's default, or in a `display: contents` element. A `RegExp` and `exact` do not search shadow roots, and `text()` and `extract()` leave them out.

Chromium snapshot-ref waits check the live element, not just whether the ref remains in the last snapshot: a hidden element is still attached, and a removed element satisfies hidden/detached.

Selectors accept CSS and Puppeteer `aria/…`, `text/…`, `xpath/…`, `pierce/…`, plus `label/…`, `placeholder/…`, `testid/…`, `alt/…`, `title/…`, and `role/<role>[name="…"]` query handlers. On Chromium-backed tabs, when no element's own text contains a `text/` query, it matches the text the page shows: `text-transform` applied, and any run of spaces, tabs and no-break spaces included, as one space. Add ` exact` inside the role name filter for exact matching; names match case-insensitively either way. On Chromium-backed tabs `role/` asks Chrome's accessibility tree for each element's role and name, so it accepts Chrome's own roles such as `DescriptionList`, finds a table Chrome classes as a layout table as `role/table` too, reaches into open shadow roots, and skips hidden and `aria-hidden` elements. On Tern it uses the kit's own rules, which also reach open shadow roots (a Tern with native DOM reads, below, asks the engine's accessibility roles and names instead), and every role and name its `observe()` reports for an element selects that element again (text-only `StaticText` entries have no `role/` selector, on either backend). Playwright-only pseudos such as `:has-text()` and `:visible` are rejected. For `<select>`, use `tab.select(selector, ...choices)` or `handle.select(...choices)`, not `fill`: choices mix strings (exact value, then label), `{label: "full text"}`, `{value: "exact value"}`, or `{index: 0}`; labels match exactly or full option text with whitespace collapsed and trimmed.

`observe()` lists interactive elements and assigns numeric ids consumed by `tab.id`; `includeAll: true` adds non-interactive accessibility nodes, and `viewportOnly: true` keeps only elements intersecting the viewport (ignored on cmux). In JavaScript Eval, printing a `tab.observe()` result, or leaving it as a cell's last value, shows every element on its own line (`[id] role states "name" value=…`), its states before the name and value, so the output's column cap cuts the text first; `.elements` keeps the data for code. `ariaSnapshot()` assigns `[ref=eN]` ids consumed by `tab.ref`; `diff: true` returns a revisioned full, unchanged, or delta object. Navigation and re-rendering invalidate handles; re-observe and act in the same Eval cell.

The same print form applies to an observation returned by `tab.run(async ({ tab }) => tab.observe())`. An observation changed after it returned (a field assigned, an element added, a getter defined, or a prototype edited in place) prints as plain `util.inspect` output instead, with every element still shown.

On Chromium-backed tabs, a page read, a selector action, `evaluate`, or a wait for page content (`waitFor`, `waitForSelector`, `waitForText`, `waitForUrl`) issued while a navigation the page asked for is on its way (a link or submit button just clicked, a script setting `location`) first waits for the new document to commit and finish parsing, so a click and the read of, or the next step on, the page it loads can share one cell. Raw pointer input (`clickAt`, `wheel`, `mouse*`) and waits for events (`waitForNavigation`, `waitForResponse`, `waitForDownload`) run at once. A request that never starts loading holds a call at most 5 s. A built-in read that loses its document to a navigation mid-call runs once more on the new one; `evaluate` never runs your code twice.

On Chromium tabs, the first `observe()`, `ariaSnapshot()` or `expect()` after an input helper or navigation waits for what the actions since the last look started: the main-frame document, fetch and XHR requests begun since the first of them, then 150 ms without DOM changes in the main document and child frames, including cross-origin frames. The wait is bounded at 3 seconds, or half the call's own budget when that is shorter, and the page is read as it is after that. A look with no action before it does not wait, a request already open before the action is not waited for, and looks issued together in one `tab.run` share one wait, including actions made while that wait runs. `expect()` is a call of its own, which cannot overlap another on its tab. Clearing or overflowing the readable request log does not discard pending settle work. The first look after `browser.open` or `goto` counts the requests the page load started.

### `tab.run(fnOrCode, options?)`

A run accepts either a serialized function or a JavaScript function-body string, plus `{ args?, timeout? }`:

```js
const hrefs = await tab.run(async ({ page }) => {
	return await page.$$eval("a", links => links.map(link => link.href));
});

const title = await tab.run("return await tab.title();", { timeout: 10 });
```

Functions receive `{ tab, page, browser, wait, assert }` as their first argument. Additional `args` follow it. `args` that is neither an array nor `null`, or a non-empty `args` with a code string, throws before the run starts; `null` passes no arguments. Plain data, functions, and `RegExp` values are serialized; the function cannot capture Eval-cell closures. Code strings use the same names as globals and allow top-level `await`. A code string returns its trailing expression or top-level `return`, as an Eval cell prints them; one ending in an assignment or a block returns nothing.

The inner `tab` is the full worker helper API. In addition to the direct surface it includes handle-returning `waitFor`/`waitForSelector` and run-scoped `waitForNavigation`/`waitForResponse`. Start a navigation/response wait before the action that triggers it.

Runs use a persistent, per-tab JavaScript runtime with ordinary Eval helpers and full Bun/Node and tool-bridge access. This is API isolation, not a security sandbox. Raw `page.setRequestInterception` and run-added request listeners are cleaned up at run end; `tab.route` handlers persist until `unroute` or tab close.

Code a run hands to `page.evaluate`, `page.evaluateHandle`, `page.$eval`, `page.$$eval`, and `page.waitForFunction` runs in the page's main world, where `tab.evaluate` runs and page globals and custom-element members live; element handles passed as arguments are adopted into it. On Chromium tabs omp's stealth patch runs every other Puppeteer evaluation in an isolated world that shares the DOM but not page scripts: `frame.evaluate`, `elementHandle.evaluate`, and any other `Page` object (`tab.page`, `frame.page()`, `browser.pages()`). Selectors resolve there too, so pass a handle to `page.evaluate(fn, handle)` to read what page scripts attached to it. A handle to a non-element value works only in the world that made it, so create one for `page.evaluate` with `page.evaluateHandle`.

The return value stays structured. Only a value matching the full observation shape receives observation printing; other structured returns, including objects with an `elements` array, keep native inspection. Nonempty text printed inside the run (`print`, `console.*`) prints in the outer Eval cell, printed images remain Eval output, and a run with no printed text emits no placeholder.

## Python API

Python exposes the same handles and direct method names, including `browser.tabs()`. `open` and `close` use keyword arguments, while `browser.tab` and `tab.id`/`tab.ref` synchronously create proxies. Keyword arguments on direct helpers become a trailing JavaScript options object.

```python
tab = await browser.open(name="main", url="https://example.com")
observation = await tab.observe(viewportOnly=True)
await tab.id(observation["elements"][0]["id"]).click()
title = await tab.run("return await tab.title();", timeout=30)
await tab.close()
```

Python `tab.run` accepts a JavaScript string only; it does not accept a Python callable.

## Browser modes

Managed `browser.open` selects visible global Chromium. Automatic Tern/cmux selection does not override that default. Explicit `app.relay:true`, an enabled `browser.relay`, or `PI_BROWSER_RELAY=1` instead selects the relay. `app.relay:false` selects managed Chromium. `PI_BROWSER_RELAY=0` disables relay; an explicit relay request then errors rather than silently opening another browser.

To control an existing user tab without navigating it:

```javascript
const targets = await browser.targets({ app: { relay: true } });
// Choose the exact target for the user-requested page from the returned list.
const tab = await browser.open({ name: "existing", app: { relay: true, target: targets[0].target } });
await tab.observe();
```

`PI_BROWSER_RELAY=only` (set for sessions started from the extension's side panel) makes the relay the session's only browser: every open, a subagent's included, drives the user's Chrome, and any `app` other than `"relay"` fails. The extension's native host serves the relay while Chrome runs; `omp browser-relay install` registers it.

Relay details:

- **Relay (`app: "relay"`):** drives the user's real Chrome through the omp extension. Opening a new name without `target` creates omp's own background tab, leaving the user's selected tab and window focus alone; `url` navigates that tab, and screenshots capture it without raising it. With several browsers on one relay, a new tab opens in the browser of the tab omp used last on that relay (for a page `tab.run` opens, the browser of its own tab), else the browser showing the first selected tab in the relay's tab list (whether or not its window is minimized), else the browser whose extension connected last. `target` borrows an existing tab by exact CDP target id or URL/title substring. Reopening a name that is already open keeps its tab, borrowed or owned. Run `omp browser-relay install`, then use _Load unpacked_ in `chrome://extensions`. When moving from the old unpinned extension, remove it first; reloading it does not migrate it to the pinned ID.
  omp emulates focus while driving a borrowed background relay tab without selecting it. If the page still refuses input, `fill`, `type` and `check` can report a mismatch rather than success. A field that only formats its value (separators, letter case, a currency or percent sign: `4242 4242 4242 4242`, `$1,234.50`) is a success, and the cell says so without printing the value; a digit, sign or decimal point the page dropped, added or moved is a mismatch, except zeros after the decimals. So is any formatting when `type` adds to text already in the field. Inspect the page before retrying; if the site needs a foreground tab, select it in Chrome first.
- **Several relays:** the omp extension runs in each Chrome profile the user opened, and each starts its own relay host. `browser.targets()` lists the pages of every relay, each entry carrying its `relay` (only that relay's pages when `app` is a relay's URL); `target` adopts a page from the relay that has it; a new tab opens in the most recently started relay (`browser.open` refuses a relay URL as `app`).

**Windows Chrome from WSL2:** Install the omp extension and native host on Windows and use [mirrored networking](https://learn.microsoft.com/windows/wsl/networking#mirrored-mode-networking). With `browser.relayUrl` unset and no local relay, fresh `app: "relay"` opens and target listings use Windows interop to discover the port and verify the relay's identity on WSL loopback. Reopening a named tab first checks its bound instance on loopback. If Chrome restarts, close the old handle before reusing its name.

Automatic Windows discovery requires `wslinfo --networking-mode` to report `mirrored`; it does not require a firewall change or a network-facing listener. WSL2 NAT cannot use this transport; use omp on Windows instead.

A subagent (a `task` child or an eval `agent()`) skips the configured relay for an open without `app`, even with `browser.relay` on or `PI_BROWSER_RELAY=1`; it needs explicit `app.relay: true` (or `app: "relay"`) to use the user's Chrome. A `/tan` clone (task depth 0) keeps its parent's defaults.

Explicit `app: "webkit"` opens omp's WebKit engine (ABKit). When the engine is missing, omp downloads it before the open's deadline starts; an installed engine is checked for an update once per process, and a failed update is logged while the installed engine runs. WebKit is never selected automatically.

Choose the intended target; do not assume the first entry is the user's requested page. Omit `url` to preserve the page. Relay failures never fall back to managed Chromium. Closing a borrowed tab releases its attachment without closing the user's page.

Explicit `app.path`, `app.args`, `app.cdp_url`, and `app.tern:true` remain incompatible with `open`; `app.target` requires relay selection. Configured `browser.cdpUrl` must be cleared for managed opens. `targets` still supports Tern and relay inspection and returns `{target, title, url, shown?, docked?, driven?, tab?}`.

Tab names are shared by the agents running on one thread of an omp process (a subagent placed on a worker thread by `task.workerThreads` has tabs of its own). An `open` of a name another agent's tab holds is refused with that agent's name, and the caller opens its own tab under another name; a subagent may still open a tab its parent or a further ancestor opened, and reuses it as it is: an open that would close it to reopen it on another browser or with other options is refused. `close({ name })` and `browser.tab(name)` act on whichever tab holds the name. Reusing one tab name across browser kinds is rejected until the existing tab is closed; only the agent that opened the tab is told to close it. Closing omp-owned Chromium pages, WebKit host views, tabs omp opened in the relay, Tern picture-in-pictures, and owned cmux surfaces closes them. Connected pages and borrowed relay tabs remain open. Spawned browser processes remain open unless `kill: true` releases their last managed tab and terminates an application owned by this process; reused processes are never killed. An application omp spawned that stays open after its last tab closes remains omp's: a later `open` of the same app reattaches to it, and it is terminated when the session (or subagent) that last held it ends, by `close({ all: true, kill: true })`, or when omp exits.

The native-webview backends retained for existing handles do not provide full Puppeteer/CDP capabilities. Tern provides fetch/XHR and navigation-response logging, not complete CDP subresource coverage; routing accepts only fetch/XHR resource types. CPU/network throttling, timezone/headers/reduced-motion emulation, CSS-transformed frame input, and tracing/profiling are unsupported; `metrics` returns navigation timing and DOM counts rather than full CDP metrics. Tern PDF accepts only `path`; storage loading restores only the current origin; `webmcp*` helpers throw (WKWebView has no WebMCP). Inspect backend-specific errors rather than assuming Chromium behavior.

Reusing one tab name across browser kinds or profile scopes is rejected until the existing tab is explicitly closed. Closing an OMP-owned tab does not clear the shared profile. Existing external handles retain their backend's close semantics: attached pages and borrowed relay/Tern pages are released without closing the user's page.

Managed Chromium has printing turned off, so a page's `window.print()` returns at once and opens no print preview; `tab.pdf()` still makes PDFs. Relay pages and other existing attached handles keep the printing setting their browser has; where printing is on, the preview opens and holds the page until the user cancels it or the tab navigates away.

### Shared, autosaved browser state

Managed opens use the OMP-owned **headed global Chromium profile**, shared across projects and sessions. `globalState: false` and omission are normalized to `true`; they cannot select a project profile. Relay opens instead use existing user-browser state without importing or copying it.

```js
const tab = await browser.open({ name: "account", url: "https://example.com" });
```

```python
tab = await browser.open(name="account", url="https://example.com")
```

Chromium automatically saves persistent cookies, localStorage, IndexedDB, service-worker data, and other persistent site data. No `saveState`/`loadState` snapshot is required. The global browser daemon remains running after its last client disconnects. Global cold starts and explicit restarts retain Chromium's session files and use `--restore-last-session` with normal “Continue where you left off” restoration, including restorable session cookies and pages. This does not override website expiry/revocation or make closed-tab sessionStorage permanent. Existing preferences are retained; global preparation fails rather than replacing an unreadable preference file. Project-scoped session cleanup is unchanged.

Headed profiles launch the installed Chrome/Edge/Chromium browser without Puppeteer's automation mode, basic password store, or mock keychain. The browser's native password manager can offer save/update prompts and autofill saved logins; credentials remain in its OS-backed store. First-run and default-browser prompts are suppressed. An installed browser (or explicit `PUPPETEER_EXECUTABLE_PATH`) is required; the headed path does not silently substitute Chrome for Testing.

A daemon-supervised companion requests native cookie-store commits during browser operation, including after the agent disconnects. It flushes after cookie-bearing responses and on a one-second timer for manual or script changes. The commit stays inside Chromium's encrypted cookie database; OMP does not export or replay login cookies. Session cookies and partition keys retain Chromium semantics, and deleted cookies are not restored from snapshots. This removes reliance on graceful shutdown, but is not a zero-loss guarantee for writes racing a crash or a stalled browser.

Existing project-scoped and headless profiles remain separate and untouched; their cookies are not copied into the headed global profile. All agent-managed opens share the same headed global profile, so clearing cookies/storage or logging out affects other projects using it.

`persist: true` is enforced independently of storage selection, including when reopening a tab another session created. It keeps the page live across turn settle, idle close, session disposal, and process exit. Disposal disconnects the worker and releases this process's browser connection without closing the page or global daemon. Persistent global targets are excluded from dead-owner orphan reaping, including after reuse promotes a previously transient tab. Explicit close still closes the page without clearing global data. Reusing a name bound to another profile or hidden browser is rejected: close it first or use a different name.

Incompatible explicit app/attach options, configured CDP for managed opens, and `allow_file_access: true` fail before launch. Explicit or enabled relay selection uses the user's existing browser instead. Automatic Tern/cmux selection never overrides the policy. A failed persistent-browser acquisition never falls back to a temporary or project-scoped profile.

On Linux under X11, Chrome 150 and later activates its window when a mouse button or touch goes down in the tab that window shows while the window is inactive, omp's CDP input included (`ContentsWebView::DidGetUserInteraction` requests focus for the page's view on such a press). In the relay, a connected browser or any other headed Chrome, `click`, `dblclick`, `tap`, `drag`, `mouseDown`, `clickAt`, a `check` or `uncheck` unless the element already has the requested state (one that refuses the change still presses; unchecking a native radio does not press), and `uploadFile` on anything but an `<input type=file>` therefore bring Chrome to the front when they target a shown tab while the user is in another window, and what the user types next goes to the page; omp does not put their app back. A control that opens a new tab or popup may still bring Chrome forward, however it is activated. The agent's browser guide carries this note on Linux hosts, and elsewhere when `browser.cdpUrl` or `browser.relayUrl` points at another machine. Keys (`type`, `fill`, `press`), `focus`, `select`, `hover`, wheel scrolling and screenshots leave the user's app in front, as does input to a tab its window is not showing; native-Wayland Chrome under GNOME does not activate either.

## Screenshots and output

`tab.screenshot({ selector?, fullPage?, silent?, annotate?, format?, quality?, ifChanged?, threshold? })` returns a saved path, or `{ path?, changed, revision, pixelChangeRatio }` when change detection is enabled. `format` is `png` or `jpeg`; integer `quality` (0–100) requires JPEG. `threshold` is a changed-pixel ratio from 0–1 and implies change detection. An unchanged tracked capture saves/emits nothing.

Chromium-backed captures never activate the tab or raise its window: a background tab, a minimized window, or a window behind other apps is captured where it is, with its current content, so the user's frontmost app keeps focus. On relay and CDP-attached browsers this includes an adopted tab the user has since switched away from. A page that has stopped drawing is captured as it was last shown: a notice says that the image may be out of date and, for a `selector` or `fullPage` capture, that it covers the whole viewport instead.

Images are saved beneath `browser.screenshotDir`, or the OS temporary directory when unset. Chromium saves full resolution when that directory or an explicit format is supplied; otherwise it saves the resized image. The model-visible image is in CSS pixels: a capture taken at a device scale above 1 is resampled to one image pixel per CSS pixel, so a position read off a viewport screenshot is the position `clickAt` takes. It is scaled down only where it would otherwise be rescaled on its way to the model: past 2000px on its longest edge (what the Anthropic Messages API client shrinks images to past 20 per request, for models without a `many-image-max-edge` rule), past the edge the model's host passes (`image-max-edge`), past the size the model's own image resize keeps (`image-tokenization`), or when it still exceeds 500 KiB at the lowest encoding quality. The image carries `detail: "original"`, so Eval's display resize leaves it as it is. A capture under 200px on its shorter edge is enlarged or padded to that floor. A `silent: true` capture on Chromium or cmux is sized from its device pixels, since its scale is not read. The capture text is one line: the size the model sees, the full-size file when one was kept, and, only when the image is not in CSS pixels, how its positions map. A scaled `fullPage` or `selector` capture states the factor from image coordinates to page or element-relative CSS pixels. A scaled viewport capture names the viewport's CSS size instead, and until the tab's next viewport screenshot `clickAt`, `mouseMove` and `drag` `{ x, y }` points are read as positions on that image and mapped to the viewport; `css: true` (`clickAt(x, y, { css: true })`, `{ x, y, css: true }`) gives viewport CSS pixels measured on the page. `wheel` and `scroll` deltas and raw `page.mouse` input inside `tab.run` are always CSS pixels. Where omp knows the viewport was resized after that screenshot (an emulated Chromium viewport, a Tern or WebKit `emulate({ viewport })`), a position on the old image throws, asking for a new screenshot; a window the user resizes is not detected. Unless `silent: true`, a capture emits an Eval image. `annotate: true` overlays numeric interactive-element labels and refreshes `tab.id` mappings. Screenshot options do not accept an output path; `diffScreenshot(baselinePath, { threshold?, output? })` does, and `pdf({ path?, ... })` writes a PDF.

Host result details preserve structured `value` separately from displayed content. Printed text is capped by the shared inline-output policy; over-cap text is stored as a session artifact and the capped text is printed.

## Safety and lifecycle

Global browser state can contain real signed-in sessions shared with other projects. Sites attribute actions to the account holder. Never log out, clear state, or take a consequential action without direct authorization. Target inspection alone never authorizes driving the user's personal pages.

On macOS, when omp's input to a relay tab opens a new tab or popup while the user is in another app, Chrome makes itself the active app; the relay puts the user's app back in front for the next half second, unless the user clicks, holds ⌘/⌃, picks an app from Spotlight or a launcher, or switches to another app, or the computer tool owns the desktop. `PI_BROWSER_RELAY_KEEP_FRONT=0` in the relay's environment turns this off.

Every agent-managed open enforces `persist: true`, so its tab is excluded from settle-freeze and idle-close management regardless of `browser.freezeOnTurnEnd` or `browser.idleCloseSec`. Changing `browser.headless` does not close persistent global tabs. Session disposal stops the worker and disconnects its connections, leaving the actual page in Chromium; process exit and later opens do not reap it. Explicit close still closes the page without clearing the global profile.
Tern/WebKit quick reads (`observe`, `ariaSnapshot`, `extract`, the wait of a whole-page `text`/`html` for a `<body>`, and screenshots) share one deadline across their preparation and capture stages: at most 20 seconds, clamped to the remaining run budget with recovery time reserved. WebKit uses native capture settling rather than waiting for an additional JavaScript animation frame. User cancellation and intentional `evaluate` timeouts do not quarantine a renderer.

Each named tab permits one active run; Chromium-backed tabs have one worker, while Tern/WebKit/cmux use their own backend. A timed-out or aborted run can recycle the worker and invalidate handles. A call on a Chromium tab whose renderer crashed (under it, or earlier while idle) fails at once and recycles the worker before returning, which reloads the page; its error says so. A page that does not come back (it crashes again as it loads, or a relay tab, which reattaching leaves crashed) closes the tab, as does any crash on a tab whose worker runs inline in the omp process. An open that navigates or resizes such a tab reloads it first and reports it. Tabs belong to the agent that opened them (its advisors included) for that agent's lifetime, across `/new`, `/resume`, fork, and branch; `browser.close({ all: true })` releases the calling agent's tabs and leaves other agents' tabs (a parent's, a subagent's) alone, and each agent's tabs close when it ends. `kill` never closes or kills relay/CDP-attached browsers.

Each named tab permits one active run; Chromium-backed tabs have one worker, while Tern/cmux use their own backend. A timed-out or aborted run can recycle the worker and invalidate handles. A call on a Chromium tab whose renderer crashed (under it, or earlier while idle) fails at once and recycles the worker before returning, which reloads the page; its error says so. A page that does not come back (it crashes again as it loads, or a relay tab, which reattaching leaves crashed) closes the tab, as does any crash on a tab whose worker runs inline in the omp process. An open that navigates or resizes such a tab reloads it first and reports it. Tabs belong to the agent that opened them (its advisors included) for that agent's lifetime, across `/new`, `/resume`, fork, and branch; `browser.close({ all: true })` releases the calling agent's tabs and leaves other agents' tabs (a parent's, a subagent's) alone, and each agent's tab workers release when it ends. `kill` never closes or kills relay/CDP-attached browsers.

Relay, connected, spawned, and cmux tabs are not auto-frozen or idle-closed. On owner disposal, relay pages omp opened close unless `persist: true`; persistent ones remain in the user's Chrome. Borrowed pages are only detached. Explicit close still closes omp-owned pages, including persistent ones.

## Common recovery

- Missing/dead tab: call `browser.open` again.
- Stale id/ref: call `observe` or `ariaSnapshot` again, then reacquire the handle. An `aria-ref` stays with its element across snapshots of a document. It finds nothing while the element is out of the document and works again if the page puts that same element back; once a later snapshot shows the element with another role or name, the old ref is gone for good. A new document numbers from `e1` again. A click through a handle or an `aria-ref` whose element the page replaced fails at once; `tab.click`, `dblclick`, `check`, `uncheck`, `uploadFile` and `frame.click` given a selector look it up again instead.
- Busy tab: await the active helper/run before issuing another.
- Selector timeout: re-observe and use a supported selector.
- Relay unavailable: open Chrome with the omp extension; check the `PI_BROWSER_RELAY` kill switch. If it is open and no relay is found, run `omp browser-relay install --no-chrome` to register the native host that serves the relay without restarting Chrome, then reload the extension. On a machine without the relay set up, `omp browser-relay install` tries to load the extension into Chrome, which can restart it; when it finds no Chrome profile it prints the manual steps. Use `app.relay:false` only when the user wants a separate managed browser. For managed opens, clear incompatible configured CDP.
- Named tab belongs to another browser/profile: close it explicitly or choose another name; no automatic profile migration occurs.
- Unresponsive WebKit renderer: if a quick read and an independent renderer probe both time out, further calls fail immediately. Explicitly `await browser.close({ name })`, then reopen the tab. Other tabs and user-owned Tern views are not terminated automatically.
- Attached target missing: inspect available pages and use a precise `target`.

`tab.run` and direct helpers execute against live browser state. Verify the actual page after every UI-changing action.
