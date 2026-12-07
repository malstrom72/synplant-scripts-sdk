# Synplant JS Console bridge: MCP server

A tiny [Model Context Protocol](https://modelcontextprotocol.io) server that lets
an MCP client (e.g. Claude Code) evaluate JavaScript against a **live** Synplant
engine and read the result back, with no GUI automation and no screen reading.

It drives the file bridge built into `JS Console.spscript`. You type `bridge on` in the
JS Console window; this server writes JS requests to a shared folder and reads the
replies the bridge writes back.

`server.js` and `server.test.js` are shared verbatim with the sibling Microtonic
Scripts SDK. Everything product-specific (names, tool prefix, default folder) lives
in the `PRODUCT` block near the top of `server.js`; keep the rest of both files
identical across the two repos.

## How it fits together

```
MCP client  ──sp_eval(code)──▶  this server  ──request.json──▶  JS Console bridge
                                                                 (eval in live engine,
                                                                  in the shared JS globals)
MCP client  ◀──value/output──   this server  ◀─response.json──  JS Console bridge
```

Because every Synplant script shares one JS global space, code you `sp_eval`
can read and drive a script running in the **main GUI layer** while the
JS Console runs in the dev layer: it's a real debugger into the running
instrument.

## Shared folder

Both ends agree on a folder inside the Sonic Charge user-documents directory
(`DIRS.DOCUMENTS`), in a `jsconsole-bridge` subfolder:

| OS      | Folder |
| ------- | ------ |
| macOS   | `~/Documents/Sonic Charge/jsconsole-bridge/` |
| Windows | `%USERPROFILE%\Documents\Sonic Charge\jsconsole-bridge\` |

**Why there, not a machine-global path?** Synplant sandboxes script file I/O. At
startup it grants scripts deep **read-write** access to one trusted location
(`userPresetsDefault`, which is exactly `DIRS.DOCUMENTS`) and prompts the user for
anything outside the trusted set. Keeping the bridge folder under `DIRS.DOCUMENTS`
means `bridge on` (and every poll/reply after it) reads and writes **without ever
triggering a file-permission prompt**. A machine-global path like `/Users/Shared`
would prompt on first use and break if denied.

This server `mkdir -p`s the folder on startup; the bridge also creates it on
`bridge on` via `makeDir`; whichever side starts first wins. The two ends must
resolve to the **same** folder: the server derives it from `os.homedir()`, the
bridge from `DIRS.DOCUMENTS`. If your install puts user documents somewhere
non-standard, set the `BRIDGE_BASE` environment variable (it must match
`jsConsole.bridgeDefaultBase()` in `JSConsole_main.js`). The folder must never be
shared with another product's bridge (for example Microtonic's): two consoles open
at once would then share `request.json` / `response.json`.

Files (all JSON):

- `request.json`: `{ seq, code }`, written by this server (temp file + atomic rename).
- `response.json`: `{ seq, ok, value, output, error }`, written by the bridge.
- `bridge.json`: `{ ready, protocol, time, owner }`, written by the bridge on
  `bridge on` (`time` is epoch ms; `owner` is a token identifying the instance that
  currently holds the bridge). The server uses `time` for the "announced N s ago"
  status.
- `server-owner.json`: `{ token, pid, time }`, written by the newest server on
  startup (temp file + atomic rename). The bridge never reads it.

Requests and replies are paired by a strictly increasing `seq` (epoch-ms based,
so it keeps climbing across restarts). The bridge ignores any `seq` it has
already handled.

> **One active bridge at a time (single owner).** The folder is a single fixed
> path, so only one Synplant instance can serve the bridge at a time. `bridge on`
> records an `owner` token in `bridge.json`. If another instance already owns it,
> `bridge on` pops an OK/Cancel dialog offering to take over; taking over writes
> the new owner, and the previous owner sees the changed token on its next tick and
> stands down, so two engines never handle the same request. To move the bridge to
> a different instance, run `bridge on` (and click OK) in that instance's
> JS Console window.

> **One MCP server at a time.** The server side has the same rule. Each server
> writes its own token to `server-owner.json` when it starts, so the newest server
> takes over the folder. A server that finds another token there stands down: it
> writes no requests, and its tools answer with an "another session took over the
> bridge" error (`sp_status` reports `STOOD DOWN`). It checks again on every call
> and takes the bridge back once the server that took over has exited. To take it
> back sooner, stop that server's process, or stop the stood-down server's own
> process: the error names both pids. The session then starts a new server, which
> takes over.

## Tools

- **`sp_eval(code, [timeout_ms])`**: evaluate `code` against the live engine.
  Returns the value of the final expression plus any `print()` output. Keep
  snippets short: each eval freezes the UI and is subject to Synplant's ~20s
  per-call suspension limit. Wrap multi-statement snippets in an IIFE so local
  `var`s do not leak into the shared global space or shadow host names like
  `save`, `load`, or `print`. Avoid evals that may open modal dialogs during a
  reload or startup. Default timeout `20000` ms.
- **`sp_reload([until], [timeout_ms])`**: rerun edited script files and, when
  `until` is supplied, poll that JavaScript expression until the new code is
  observably live. The `reload` action is asynchronous, so prefer this over a
  bare `sp_eval("performCushyAction('reload')")`. Without `until`, the tool
  invokes the reload but warns that it cannot determine when the rerun has
  finished. Default timeout `10000` ms.
- **`sp_status()`**: check whether the bridge is actually **responding**. It probes
  (a trivial eval with a short timeout) and reports `bridge: LIVE` or `bridge: NOT
  RESPONDING`, rather than trusting the `bridge.json` presence file, which lingers
  after the console is closed. See [When the bridge doesn't respond](#when-the-bridge-doesnt-respond).

The bridge holds one request and one reply at a time, so the server runs tool calls
strictly one after another; calls made in parallel queue, and the wait counts against
their `timeout_ms`. While a call is in progress, the status tool reports `bridge: BUSY`
instead of probing. A call that times out withdraws its request, so a bridge that was
only blocked (for example by a modal dialog) does not run it later. A request the bridge
had already started still runs to completion.

## Install

Requires Node ≥ 18 (no dependencies, no build step).

### 1. Install the JS Console into Synplant

Copy the `JS Console.spscript` folder (at the repo root) into your Synplant Scripts
folder. The quickest way to find that folder is the script menu in Synplant →
**Open Scripts Folder** (it is `DIRS.SCRIPTS`).

On Windows, before the bridge exists, the SDK helper can usually locate the same
folder from the Sonic Charge registry keys:

```bat
tools\locate-scripts-folder.cmd -Verify
```

Treat that output as a candidate to confirm, not as a replacement for
`DIRS.SCRIPTS` / **Open Scripts Folder**. If the target is under
`C:\Program Files\Sonic Charge\`, copying the console may need elevation; for
repeated development, consider linking the live scripts folder to a project
`scripts` folder first.

Once the target is confirmed, copy the SDK's bridged console with:

```sh
node tools/install-jsconsole.js "<Synplant Scripts folder>"
```

The helper refuses to run unless the source console contains the bridge commands,
which avoids accidentally installing a plain JS Console copy.

### 2. Register the MCP server

This repo ships a project-scoped [`.mcp.json`](../../.mcp.json) at its root, so
opening the project in Claude Code offers the server automatically; approve the
one-time prompt and you're done. No per-developer setup; the `server.js` path is
resolved relative to the repo root.

To register it manually instead (e.g. from outside the repo, or for a single
user), use:

```sh
claude mcp add synplant-bridge -- node /ABS/PATH/TO/synplant-scripts-sdk/tools/jsconsole-bridge-mcp/server.js
```

On Windows:

```bat
claude mcp add synplant-bridge -- node C:\ABS\PATH\TO\synplant-scripts-sdk\tools\jsconsole-bridge-mcp\server.js
```

### Other MCP clients

`.mcp.json` is Claude Code's convention. Point any other MCP client at
`node tools/jsconsole-bridge-mcp/server.js`. Every client goes through this
server: no script, test client or agent reads or writes the bridge folder
itself. A second writer there makes the server stand down.

## Usage

1. Open Synplant, open the **JS Console** from the script menu, and type `bridge on`.
2. From the MCP client, call `sp_status` to confirm `bridge: LIVE`, then
   `sp_eval` with a snippet, e.g. `getElement('patch').genome.flt_freq`.

You'll see each command echo as `BRIDGE> …` in the JS Console window.

## Running a script over the bridge

Use Synplant's `run()` with the script's `.js` entry point relative to the live
Synplant Scripts folder:

```js
sp_eval("run('Four Knobs.spscript/Four Knobs.js')")
```

For GUI packages the entry `.js` normally calls `displayCushy(...)`, which opens the
package window on its layer.

## Checking the currently open script

To check which script window is open, read the relevant layer:

```js
sp_eval("getDisplayedCushy('script')")
```

## Reloading the target script over the bridge

The console's `reload` / `reset` are JS Console *commands*, not globals, so
`sp_eval("reload")` just throws `ReferenceError`. To rerun the script files and
rebuild the GUI from the host (the edit → reload → re-test loop), use
`sp_reload` with an expression that observes your change:

```js
sp_reload({ until: "typeof myScript.newAction !== 'undefined'" })
```

A normal reload reruns the JavaScript files but keeps the engine and globals
alive. It does not close the current script window, so **the bridge survives its
own reload** and keeps working.

The `reload` action is asynchronous: its script rerun is not finished when
`performCushyAction('reload')` returns, so an eval sent immediately afterwards
can still observe the old code. Reload also always returns `true`; that value is
not a completion signal. If no useful predicate is available, a bare
`sp_eval("performCushyAction('reload')")` can still invoke it, but callers must
not assume the new code is live yet.

Do **not** drive a full reset (`performCushyAction('reload', 'reset')`) over the
bridge: it wipes JS memory, tearing down the JS Console and the bridge. After that
you must re-enable `bridge on` from the JS Console window. Do resets from the GUI.

## When the bridge doesn't respond

`sp_eval` timing out, or `sp_status` reporting `bridge: NOT RESPONDING`, means the
bridge isn't answering. **Diagnose in order of likelihood. A modal dialog is the
*least* common cause, not the first thing to check:**

1. **Is the JS Console window open in Synplant?** If it was closed, reopen it.
2. **Was `bridge on` typed in it _this session_?** A `bridge.json` presence file is
   written once on `bridge on` and lingers afterward, so it does **not** prove the
   bridge is live. That is exactly why `sp_status` probes instead of trusting it.
   Re-type `bridge on`.
3. **Is Synplant running at all?**
4. **Only if the bridge _was_ working and just stopped** is a modal dialog the likely
   cause. The bridge tick runs on Synplant's UI thread, so a synchronous modal
   (`display(...)` from a startup/reload path, or a Cushy/IVG load-error dialog
   such as an invalid pre-multiplied `#AARRGGBB` color) freezes the tick until
   dismissed. The tell is `last reply seq` frozen *below* `last request seq` after it
   had been advancing (a `sp_eval` timeout reports both numbers). Dismiss the
   dialog in Synplant, then run `bridge off` / `bridge on`.

`sp_status` distinguishes these cases: it probes the bridge (a trivial eval with a
short timeout) and reports `LIVE` or `NOT RESPONDING` rather than trusting the
presence file. Re-run it before sending another eval.

When iterating on GUI packages, run CushyLint and static IVG checks first, then use
normal reload evals only after the package is unlikely to throw a load-time modal.
