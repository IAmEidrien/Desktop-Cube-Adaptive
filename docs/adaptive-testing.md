<!-- SPDX-FileCopyrightText: Eidrien -->
<!-- SPDX-License-Identifier: CC-BY-4.0 -->

# Adaptive compatibility testing

The October results below are historical. The later lifecycle, effective-policy
and sticky-presentation checkpoints, expanded peer coverage and remaining
limitations are recorded in [compatibility-checkpoints.md](compatibility-checkpoints.md).

Candidate: 35-adaptive1, tested October 27, 2026. These are isolated software-rendered
GNOME sessions with real GTK windows and virtual pointer input, not Eidrien's
physical desktop. Compatibility does not imply full support; Eidrien personally
uses GNOME 46.

| Shell | Session | Result |
| --- | --- | --- |
| 46.0 (Mutter 46.2) | Wayland | Pass, stock and V-Shell 51.3 with D2D-A |
| 46.0 (Mutter 46.2) | Xorg | Pass, stock |
| 48.7 | Wayland | Pass, stock |
| 50.1 | Wayland | Pass, stock |
| 51.0 | Wayland | Pass, stock, including two virtual monitors |

The GNOME 46 V-Shell runs cover both vertical and horizontal layouts, with
workspace thumbnails disabled (positions 4 and 9). They check effective D2D-A
placement on all four sides, reuse of existing workspace actors, edge dwell and
cancellation, native distant drops, a real pointer drag/drop across four
workspaces, app-grid isolation, disable/re-enable and restoration of fit state.
The vertical combination also passes dynamic-workspace collection pause/resume
and a distant drop while collection is paused. The two-monitor GNOME 51 run
checks secondary-view fit bounds and a native drop changing monitor and workspace.

The metadata's GNOME 45–51 range follows upstream 35. Versions 45, 47 and 49 were
not executed in this round; compatibility there is inherited/inferred. Xorg on
48, peer-extension combinations on newer Shells, physical mixed-DPI/GPU setups,
touch input and long-running suspend/resume behavior remain unverified. The
upstream multi-monitor X11 projection limitation remains.

One stress-test issue remains: repeatedly rebuilding the dock on all four sides
while the Overview stays open sometimes leaves the Cube/V-Shell window layout
with invalid allocations. Edge detection still follows the effective dock side;
the normal drag runs pass before this repeated reconfiguration. A follow-up run
with Cube disabled had finite window geometry. The exact interaction is not yet
isolated, so this candidate should also be checked when changing dock placement
on the real desktop. This is not counted as a clean pass for that stress case.

## Reproducing native checks

Use a disposable GNOME environment with GJS/GTK4, Xvfb, D-Bus and GLib tools.
Build `make zip` first. The harness isolates settings, extensions, clients and
logs under a new output directory and cleans up its compositor afterward:

```bash
python3 tests/native/run.py --version 46 --output /tmp/cube-46-test \
  --vshell /path/to/vertical-workspaces --dock /path/to/dash-to-dock-adaptive
```

Add `--axis horizontal` for the other workspace axis. Omit the peer arguments
for stock Shell; use `--xorg` for the X11 fallback. GNOME 50+ uses the headless
backend and accepts `--monitors 2`. Run each version in its own matching runtime.
Do not run against an existing desktop session. `result.json`, `progress.json`
and `shell.log` contain the results and diagnostics. Missing system services in
minimal sessions generate unrelated log warnings; passing assertions alone do
not establish that every warning is harmless on a full desktop.

The preferences smoke test uses real GTK/libadwaita widgets, resources and
bindings, with the extension registration supplied by the harness:

```bash
GSETTINGS_BACKEND=memory dbus-run-session -- xvfb-run -a \
  gjs -m tests/native/prefs.js "$PWD"
```

GNOME's private Shew typelib/library directories may need adding to
`GI_TYPELIB_PATH` and `LD_LIBRARY_PATH` in minimal environments.

Static/schema checks, policy/lifecycle regressions, promotion-controller tests,
ZIP packaging, clang-format and REUSE license checks complement the native runs.
GitHub CI performs the static/package checks; it does not run a GNOME compositor.


The coordinated compatibility checkpoints can be reproduced separately:

```bash
python3 tests/native/run.py --version 46 --checkpoint 1 --output /tmp/cube-lifecycle \
  --vshell /path/to/vertical-workspaces
python3 tests/native/run.py --version 46 --checkpoint 2 --output /tmp/cube-policy \
  --vshell /path/to/vertical-workspaces
python3 tests/native/run.py --version 46 --checkpoint 3 --output /tmp/cube-sticky \
  --vshell /path/to/vertical-workspaces
```

Checkpoint 1 exercises both activation orders and repeated peer rebuilds.
Checkpoint 2 opens the real preferences process and verifies live ownership.
Checkpoint 3 exercises Overview previews and desktop animation clones separately.
`--checkpoint peer` runs the lifecycle control with Cube never enabled. Compatibility
probes force animations on for software-rendered sessions; the sticky probe also
exercises reduced-motion completion. Inspect `shell.log` as well as assertions.

## Spatial rendering and transition coverage

The Overview click action remains attached to the native preview container.
DC-A suppresses ordinary picking on a face and its empty preview container
when the wallpaper reaches zero opacity. Shell DND uses `PickMode.ALL` and
still resolves the native workspace delegate. Visible previews retain their
own input. Neutral rounded surfaces fill wallpaper-free spatial destinations
without adding pickable actors or changing the Shell's background hierarchy.

A mapped St adjustment drives the 250 ms unfold and fold through Shell's
native fit-single/fit-all allocation path. Actual Overview state stays in
the window picker. Shell's animation helper accounts for system reduced
motion and V-Shell's global animation speed. Dynamic workspace collection stays
blocked until folding completes, and the extra destination fades with progress
without changing the ordinary cube angle. Overview exit, display changes,
peer rebuild and disable release the temporary state immediately.

The native spatial probe records per-update progress, fit, projected boxes,
rotation, depth, wallpaper and surface opacity in `spatial-frames.json`.
It checks multiple intermediate samples, monotonicity, finite geometry,
wallpaper visibility and reduced-motion completion. Use both V-Shell
orientations with thumbnails disabled to exercise the animation speed cases.
The frame data describes native actors. Pixel-level flashes, theme appearance
and depth ordering still need visual review of a running compositor.

### Spatial grid and drag geometry

The spatial layout gives Shell enough space to lay out each native workspace
before scaling the whole face into a grid cell. This keeps fixed preview chrome
from consuming the drop area as more windows open. The grid uses monitor
geometry, workspace orientation and workspace count. It is active only during
spatial presentation. The existing drag threshold and dwell delay
still apply. Shell handles drops and cancellation.

The drag clone starts at the projected extents of the allocated preview.
After preview chrome disappears, the preferred size can briefly describe the
full client window. Using the extents keeps the clone at its on-screen size and
allows native DND to retain the original grab point. Shell's drag size limit
is suspended for this clone and restored when the source is released.

The spatial probe logs preview dimensions, drag sizes, offsets and target
bounds in `geometry.json`. It compares one and thirteen GTK windows on the
source workspace, exercises Escape snapback, and drags to an empty workspace
and back to the crowded one with the wallpaper hidden.

A workspace switch while the view awaits allocation can skip Shell's normal
scroll update. The display adjustment listener checks the position used by
each mapped cube view after Shell processes the change and refreshes only
stale transforms. Workspace comparisons use object identity during dynamic
collection, when removed workspaces can already lack a valid index.

## Panel task membership

Use `--checkpoint tasks --tasks /path/to/tasks-in-panel-adaptive` with the
isolated runner. Add `--scale 2` for a 2560×1600 nested Wayland output with a
verified Shell scale factor of two. The probe checks actual layout slots,
two minimized windows of one application, focus and workspace filtering,
panel concealment, unminimizing and both extension orders. GNOME 46.0 passed
at 1× standalone with TIP-A and at 2× with V-Shell and TIP-A.

The optional `watchDisplayedWindows` subscription returns exact primary
activation targets. Older peers without it leave minimized previews in place.
Neither workspace membership nor minimized state is inferred from the panel.

## Continuous pinned window presentation

The Overview uses the adjacent workspace layouts as endpoints for the current
scroll adjustment. Only the nearer preview paints, accepts focus and participates
in picking. Its local transform compensates for face rotation and interpolates
the two allocated slots in view coordinates. Endpoint changes reconcile the
temporary slots before redraw. A drag keeps its source through native snapback.

Desktop switching uses the native stationary overlay and its normal stacking.
Only a change of membership during an animation needs a temporary clone to
bridge Shell's snapshot of the window groups. Moving windows stay on the native
drag path.

Use `--checkpoint 3` for the pinned window probe. It drives the real workspace
adjustment forward and back between unequal layouts, samples stage geometry in
`geometry.json`, checks Escape during a pointer drag, and records desktop switch
progress and overlay visibility in `sticky-frames.json`. These tests exercise
Shell actors and virtual input. A physical touchpad and visual inspection of
overlapping windows are still needed to assess smoothness and occlusion.

## Native regression coverage for workspace presentation

GNOME Shell 46.0 passed task membership, pinned presentation and spatial
dragging in isolated nested Wayland sessions at 1× and 2×. The task tests used
a matching Tasks in Panel Adaptive checkout and exercised both enable orders.
The 2× peer run used V-Shell's vertical layout. Both V-Shell orientations
passed the pinned and spatial probes with thumbnails disabled. The spatial
peer runs also loaded Dash to Dock Adaptive. A separate lifecycle run toggled
V-Shell and Cube in both orders and checked restoration of the Shell methods.

With six workspaces at 2× in the vertical peer run, the measured destination
was 656 × 394 stage pixels with either one or thirteen source windows.
The crowded preview measured 389.9 × 272.9 before the grab and the native
drag clone measured 390.2 × 273.1. The probe checks every destination and
allows three pixels of rounding error for dimensions and grab offsets.

Shell 48.8 (nested Wayland), 50.6 and 51.2 (headless Wayland) passed all
three probes at 1× without V-Shell or a dock. The spatial probe also passed
on 51.2 with two virtual monitors, including the secondary native drop and
fit restoration. Minimal runtime logs include missing login1 service warnings.
The tests use GTK clients, virtual input and software rendering. They leave
physical gestures, mixed-scale hardware, X11, Shell 45, 47 and 49, and
visual checks with Blur My Shell unverified for this change.
