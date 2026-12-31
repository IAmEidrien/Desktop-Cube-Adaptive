// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: MIT
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import {getLoginManager} from 'resource:///org/gnome/shell/misc/loginManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {WindowPreview} from 'resource:///org/gnome/shell/ui/windowPreview.js';
import {Workspace} from 'resource:///org/gnome/shell/ui/workspace.js';

const TASKS = 'tasks-in-panel-adaptive@eidrien.local';

export function representedMinimized(window, targets) {
  return window.minimized && !!targets?.has(window);
}

export function stickyOnFace(sticky, face, active) {
  return !sticky || face === null || face === active;
}

// The same two endpoints apply to a gesture in either direction. Clamping
// keeps overshoot and changes to the trailing workspace inside the live view.
export function segment(value, count) {
  const position = Math.max(0, Math.min(value, count - 1));
  const from = Math.floor(position), to = Math.ceil(position);
  return {from, to, t: position - from};
}

// Express a front-facing rectangle in the moving parent's coordinates.
// Clutter adds the actor's allocation and pivot after its local transform.
// The common view still supplies pitch and the monitor's perspective.
function place(actor, ancestor, rect) {
  const parent = actor.get_parent();
  const face   = parent.get_parent();
  if (face.get_parent() !== ancestor) return;
  const matrix        = parent.get_transform().multiply(face.get_transform());
  const [ok, inverse] = matrix.inverse();
  if (!ok) return;
  const [px, py] = actor.get_pivot_point();
  const x = px * actor.width, y = py * actor.height;
  const target = new Graphene.Matrix();
  target.init_identity();
  target.translate(new Graphene.Point3D({x, y}));
  target.scale(rect.sx, rect.sy, 1);
  target.translate(new Graphene.Point3D({x: rect.x, y: rect.y, z: rect.z}));
  const local = target.multiply(inverse);
  local.translate(new Graphene.Point3D({x: -actor.x - x, y: -actor.y - y}));
  actor.set_transform(local);
}

// Only presentation actors are changed. Window stickiness, workspace membership,
// source actor visibility and native drag/drop operations remain Shell-owned.
export class StickyPresentation {
  constructor(owner) {
    this._owner     = owner;
    this._enabled   = true;
    this._signals   = [];
    this._windows   = new Map();
    this._affected  = new Set();
    this._groups    = new Map();
    this._patches   = [];
    this._dropDepth = 0;
    this._targets   = null;
    this._segments  = new WeakMap();
    this._poses     = new Map();
    this._raised    = new WeakSet();
    // Shell can rebase later extensions without changing their state.
    // Even an unrelated extension notification can mean a new task bar.
    this._connect(Main.extensionManager, 'extension-state-changed',
                  () => this._bindTasks());
    this._connect(Main.overview, 'showing', () => this._bindTasks());
    this._connect(Main.sessionMode, 'updated', () => this._bindTasks());
    this._connect(getLoginManager(), 'prepare-for-sleep', (_manager, sleeping) => {
      if (!sleeping) this._bindTasks();
    });
    this._bindTasks();
    const policy = this;
    const proto = Workspace.prototype, original = proto._isMyWindow;
    this._patch(proto, '_isMyWindow', function(window) {
      return original.call(this, window) &&
        (!policy._enabled || policy._dropDepth ||
         (!representedMinimized(window, policy._targets) &&
          policy._onFace(window, this)));
    });
    // Shell restacks on hover as well as on changes to the desktop stack.
    // Run after the entire sibling chain has been rebuilt.
    for (const [target, name] of [[WindowPreview.prototype, '_restack'],
                                  [proto, 'syncStacking'], [proto, '_addWindowClone']]) {
      const method = target[name];
      this._patch(target, name, function(...args) {
        const result = method.apply(this, args);
        if (policy._enabled) policy._foreground(this._workspace ?? this);
        return result;
      });
    }
    for (const name of ['handleDragOver', 'acceptDrop']) {
      const method = proto[name];
      this._patch(proto, name, function(...args) {
        policy._dropDepth++;
        try {
          return method.apply(this, args);
        } finally {
          policy._dropDepth--;
        }
      });
    }
    this._connect(global.display, 'window-created', (_d, w) => this._watch(w));
    this._connect(global.display, 'restacked', () => this.queue());
    this._connect(global.workspace_manager, 'active-workspace-changed',
                  () => this.queue());
    this._connect(Main.overview, 'shown', () => this.queue());
    this._connect(Main.overview, 'hiding', () => {
      const handoff = this._poses.size > 0;
      this.resetViews();
      // Drop the measurement slot before the exit animation can paint it.
      if (handoff) this._syncOverview(true);
    });
    this._connect(Main.overview, 'window-drag-begin', (_o, w) => {
      this._dragged = w;
    });
    // Cancellation precedes native snapback. Retain its source until drag-end.
    this._connect(Main.overview, 'window-drag-end', () => {
      this._dragged = null;
      this.resetViews();
      this.queue();
    });
    for (const actor of global.get_window_actors()) this._watch(actor.meta_window);
    this.queue();
  }
  _foreground(face) {
    const parent = face._container;
    if (!parent || !this._affected.size) return;
    const pinned = face._windows.filter(p => !p.inDrag && p.get_parent() === parent &&
                                          p.metaWindow.is_on_all_workspaces());
    if (!pinned.length) return;
    // Shell may raise the newly active workspace before the scroll
    // adjustment reaches it. Reassert the painted endpoint across faces.
    const view = face.get_parent();
    const span = this._segments.get(view);
    if (span && face === (span.t < 0.5 ? span.a : span.b) && face.get_next_sibling())
      view.set_child_above_sibling(face, null);
    // Clutter paints and picks in sibling order. Keep the actual previews
    // in WorkspaceLayout so allocation, overlay and DND all use one transform.
    if (pinned.length > 1) {
      const order =
        global.display.sort_windows_by_stacking(pinned.map(p => p.metaWindow));
      pinned.sort((a, b) => order.indexOf(a.metaWindow) - order.indexOf(b.metaWindow));
    }
    let above = null;
    for (const preview of pinned.reverse()) {
      this._raised.add(preview);
      if (preview.get_next_sibling() !== above) {
        if (above)
          parent.set_child_below_sibling(preview, above);
        else
          parent.set_child_above_sibling(preview, null);
      }
      above = preview;
    }
  }
  updateView(view, faces, cubeMode) {
    const previous      = this._segments.get(view);
    const {from, to, t} = segment(view._scrollAdjustment.value, faces.length);
    // Face sorting puts the smallest absolute angle last (the higher
    // index wins a tie). Use the same midpoint as the interpolation handoff.
    const front = faces[t < 0.5 ? from : to];
    // A drop can empty a dynamic workspace. Its actor may outlive its
    // Mutter index during workspace collection, so compare live identities.
    const settled = from === to &&
      faces[from]?.metaWorkspace === global.workspace_manager.get_active_workspace();
    if (cubeMode < 0.999 || settled || !this._affected.size) {
      if (previous) {
        this._segments.delete(view);
        this.queue();
      }
      if (front) this._foreground(front);
      return;
    }
    // Only reconcile membership at a segment boundary or a handoff.
    // Ordinary gesture updates need just the current preview transforms.
    if (previous?.a === faces[from] && previous.b === faces[to]) {
      const handoff = (previous.t < 0.5) !== (t < 0.5);
      previous.t    = t;
      this._foreground(front);
      if (!handoff) {
        if (this._poses.size) this._queuePlacement();
        return;
      }
    } else {
      this._segments.set(view, {a: faces[from], b: faces[to], t});
      this._foreground(front);
    }
    this.queue();
  }
  resetViews() {
    this._segments = new WeakMap();
    if (this._placement) global.compositor.get_laters().remove(this._placement);
    this._placement = 0;
    for (const preview of this._poses.keys()) this._restore(preview);
    this.queue();
  }
  _onFace(window, face) {
    const span = this._segments.get(face.get_parent());
    if (span && window.is_on_all_workspaces()) return span.a === face || span.b === face;
    return stickyOnFace(window.is_on_all_workspaces(), face.metaWorkspace ?? null,
                        global.workspace_manager.get_active_workspace());
  }
  _restore(preview) {
    const saved = this._poses.get(preview);
    if (!saved) return;
    this._poses.delete(preview);
    preview.disconnect(saved.destroy);
    preview.disconnect(saved.allocation);
    preview.set_transform(null);
    preview.opacity   = saved.opacity;
    preview.can_focus = saved.focus;
    Shell.util_set_hidden_from_pick(preview, false);
  }
  _pose(preview, shown) {
    let saved = this._poses.get(preview);
    if (!saved) {
      saved = {
        opacity: preview.opacity,
        focus: preview.can_focus,
        destroy: preview.connect('destroy', () => this._poses.delete(preview)),
        allocation: preview.connect('notify::allocation', () => this._queuePlacement()),
      };
      this._poses.set(preview, saved);
    }
    preview.opacity   = shown ? saved.opacity : 0;
    preview.can_focus = shown && saved.focus;
    Shell.util_set_hidden_from_pick(preview, !shown);
  }
  _interpolate(window, span) {
    const {a, b, t} = span;
    const left      = a._windows.find(p => p.metaWindow === window);
    const right     = b._windows.find(p => p.metaWindow === window);
    if (!left || !right) return;
    // Both native layouts supply live slots. Paint and pick only the preview
    // on the front face, above its ordinary previews.
    const near = t < 0.5 ? left : right;
    this._pose(left, near === left);
    this._pose(right, near === right);
    window._delegate = near;
    this._queuePlacement();
  }
  _queuePlacement() {
    if (!this._enabled || this._placement) return;
    this._placement =
      global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
        this._placement = 0;
        for (const preview of this._poses.keys()) {
          if (preview.opacity && !preview.inDrag) this._placePreview(preview);
        }
        return GLib.SOURCE_REMOVE;
      });
  }
  _placePreview(near) {
    const view = near._workspace.get_parent();
    const span = this._segments.get(view);
    if (!span || span.a === span.b) return;
    const {a, b, t} = span;
    const left      = a._windows.find(p => p.metaWindow === near.metaWindow);
    const right     = b._windows.find(p => p.metaWindow === near.metaWindow);
    if (!left || !right) return;
    // An adjustment notification queues a layout. On some Shell versions
    // BEFORE_REDRAW runs before that layout, when x/y can still report zero.
    const first  = a.get_allocation_box();
    const second = b.get_allocation_box();
    if (![left, right].every(p => p.width > 0 && p.height > 0)) return;
    const mix = (x, y) => x + (y - x) * t;
    place(near, view, {
      x: mix(first.x1 + a.translation_x + a._container.x + left.x,
             second.x1 + b.translation_x + b._container.x + right.x),
      y: mix(first.y1 + a.translation_y + a._container.y + left.y,
             second.y1 + b.translation_y + b._container.y + right.y),
      z: mix(a.translation_z + a._container.translation_z + left.translation_z,
             b.translation_z + b._container.translation_z + right.translation_z),
      sx: mix(left.width, right.width) / near.width,
      sy: mix(left.height, right.height) / near.height,
    });
  }
  _unbindTasks() {
    this._subscription = null;
    if (this._retry) GLib.source_remove(this._retry);
    this._retry   = 0;
    const stop    = this._unwatch;
    this._unwatch = null;
    try {
      stop?.();
    } catch (error) {
      logError(error, 'Desktop Cube could not disconnect the previous task bar');
    }
  }
  _setTargets(windows) {
    // Keep withdrawn targets in the reconciliation set until their layout
    // slots have been restored, including while Overview is closed.
    for (const window of this._targets ?? [])
      if (this._windows.has(window) && window.minimized) this._affected.add(window);
    this._targets = windows === null ? null : new Set(windows);
    for (const window of this._targets ?? [])
      if (window.minimized) this._affected.add(window);
    this.queue();
  }
  _bindTasks() {
    this._unbindTasks();
    const peer     = Main.extensionManager.lookup(TASKS);
    const provider = peer?.state === 1 ? peer.stateObj : null;
    const watch    = provider?.watchRestorableWindows ?? provider?.watchDisplayedWindows;
    if (typeof watch !== 'function') {
      this._setTargets(null);
      return;
    }
    const token        = {};
    this._subscription = token;
    let delivered      = false;
    try {
      const stop = watch.call(provider, windows => {
        if (!this._enabled || token !== this._subscription) return;
        this._setTargets(windows);
        if (windows !== null) {
          delivered = true;
          return;
        }
        // Bar destruction precedes its replacement during a rebase.
        // Retry once outside the destroy signal, never poll an absent peer.
        this._subscription = null;
        if (!delivered) return;
        this._retry = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
          this._retry = 0;
          this._bindTasks();
          return GLib.SOURCE_REMOVE;
        });
      });
      if (typeof stop === 'function') {
        if (delivered && token === this._subscription) {
          this._unwatch = stop;
          return;
        }
        stop();
      }
    } catch (error) {
      logError(error, 'Desktop Cube could not subscribe to panel tasks');
    }
    if (token === this._subscription) {
      this._subscription = null;
      this._setTargets(null);
    }
  }
  _patch(object, name, wrapper) {
    const original = object[name];
    object[name]   = wrapper;
    this._patches.push({object, name, original, wrapper});
  }
  _connect(object, signal, callback) {
    this._signals.push([object, object.connect(signal, callback)]);
  }
  _watch(window) {
    if (!window || this._windows.has(window)) return;
    const changed = () => {
      if (window.is_on_all_workspaces() || representedMinimized(window, this._targets))
        this._affected.add(window);
      this.queue();
    };
    const ids = [
      window.connect('workspace-changed', changed),
      window.connect('notify::on-all-workspaces', changed),
      window.connect('notify::minimized', changed),
      window.connect('unmanaging',
                     () => {
                       for (const id of this._windows.get(window) || [])
                         window.disconnect(id);
                       // V-Shell's animation teardown restores source scales
                       // from this list. Never leave an unmanaged actor in it.
                       const actor = window.get_compositor_private();
                       for (const group of this._groups.keys())
                         if (Array.isArray(group._hiddenWindows))
                           group._hiddenWindows =
                             group._hiddenWindows.filter(a => a !== actor);
                       this._windows.delete(window);
                       this._affected.delete(window);
                       this._targets?.delete(window);
                       this.queue();
                     })
    ];
    this._windows.set(window, ids);
    changed();
  }
  queue() {
    if (!this._enabled || this._later) return;
    this._later = global.compositor.get_laters().add(Meta.LaterType.RESIZE, () => {
      this._later = 0;
      this._syncOverview();
      for (const [group, state] of this._groups) {
        state.order = global.get_window_actors();
        this.syncDesktop(group);
      }
      return GLib.SOURCE_REMOVE;
    });
  }
  _workspaces() {
    const result  = [];
    const display = Main.overview?._overview?.controls?._workspacesDisplay;
    for (const outer of display?._workspacesViews || []) {
      const view = outer._workspacesView ?? outer;
      result.push(...(view._workspaces ?? (view._workspace ? [view._workspace] : [])));
    }
    return result;
  }
  _syncOverview(closing = false) {
    if (this._enabled && !Main.overview.visibleTarget && !closing) return;
    const workspaces = this._workspaces();
    const active     = global.workspace_manager.get_active_workspace();
    for (const preview of this._poses.keys()) {
      const face = preview._workspace;
      const span = this._segments.get(face.get_parent());
      if (!span || span.a === span.b || !preview.metaWindow.is_on_all_workspaces() ||
          (face !== span.a && face !== span.b))
        this._restore(preview);
    }
    // Add the destination before removing obsolete previews. The entire handoff
    // happens before redraw, and an in-progress native DND source is retained.
    workspaces.sort((a, b) =>
                      (b.metaWorkspace === active) - (a.metaWorkspace === active));
    for (const window of this._affected) {
      if (this._enabled &&
          (window === this._dragged ||
           (this._owner?._spatial?.dragging && window === this._owner._spatial._window)))
        continue;
      if (!window.get_compositor_private()) continue;
      for (const workspace of workspaces) {
        const present = workspace.containsMetaWindow(window),
              wanted =
                workspace._isMyWindow(window) && workspace._isOverviewWindow(window);
        if (wanted && !present) {
          workspace._doAddWindow(window);
          const added = workspace._windows.find(c => c.metaWindow === window);
          if (added) {
            added.remove_all_transitions();
            added.set_scale(1, 1);
            added.set_pivot_point(0, 0);
          }
        } else if (!wanted && present) {
          // Native removal starts a pointer-polling layout-freeze timeout. This
          // programmatic handoff needs no freeze. Use its clone/layout removal
          // primitive and release the corresponding skip-taskbar handler.
          // Shell normally gets a restack after a real window disappears.
          // A task change has no such event. Unlink the sibling before
          // removal can trigger a focus-out or overlay restack.
          const removed = workspace._windows.find(p => p.metaWindow === window);
          for (const other of workspace._windows)
            if (other._stackAbove === removed)
              other._stackAbove = removed._stackAbove ?? null;
          const clone = workspace._removeWindowClone(window);
          const id    = workspace._skipTaskbarSignals?.get(window);
          if (id) window.disconnect(id);
          workspace._skipTaskbarSignals?.delete(window);
          clone?.destroy();
        }
      }
      if (window.is_on_all_workspaces() && this._enabled) {
        const face = workspaces.find(w => w.containsMetaWindow(window));
        if (face) {
          const view = face.get_parent();
          const span = this._segments.get(view);
          if (span && span.a !== span.b)
            this._interpolate(window, span);
          else
            window._delegate = face._windows.find(p => p.metaWindow === window);
        }
      }
      if (!window.is_on_all_workspaces() && !representedMinimized(window, this._targets))
        this._affected.delete(window);
    }
    // Unpinning and extension disable need not emit a Mutter restack.
    // Rebuild Shell's ordinary chain for any surviving former foreground.
    let indices;
    for (const face of workspaces) {
      const released =
        face._windows.filter(p => this._raised.has(p) &&
                               (!this._enabled || !p.metaWindow.is_on_all_workspaces()));
      if (released.length) {
        for (const p of released) this._raised.delete(p);
        indices ??= Object.fromEntries(global.get_window_actors().map(
          (actor, i) => [actor.meta_window.get_stable_sequence(), i]));
        face.syncStacking(indices);
      } else if (this._enabled) {
        this._foreground(face);
      }
    }
  }
  track(monitors) {
    for (const group of monitors) {
      if (this._groups.has(group)) continue;
      const overlay = group.get_children().find(c => c._windowRecords && !c._workspace);
      if (!overlay) continue;
      const state = {
        overlay,
        clones: new Map(),
        hidden: new Map(),
        order: global.get_window_actors(),
        membership: []
      };
      // Older Shell versions stack by querying current membership, although its records
      // are a snapshot. Stick/unstick or new windows can otherwise make that
      // native callback dereference a record which was never created.
      for (const face of [overlay, ...group._workspaceGroups]) {
        const descriptor = Object.getOwnPropertyDescriptor(face, '_shouldShowWindow');
        const original   = face._shouldShowWindow;
        const wrapper    = function(window) {
          return original.call(this, window) &&
            this._windowRecords.some(r => r.windowActor.meta_window === window);
        };
        face._shouldShowWindow = wrapper;
        state.membership.push({face, descriptor, wrapper});
      }
      state.destroy = group.connect('destroy', () => {
        this._groups.delete(group);
        // A face may be absent (for example the excluded empty workspace).
        // Unparented clones are not owned by the destroyed monitor actor.
        for (const clone of state.clones.values())
          if (!clone.get_parent()) clone.destroy();
        state.clones.clear();
        state.hidden.clear();
      });
      this._groups.set(group, state);
      this.syncDesktop(group);
    }
  }
  _hide(state, clone) {
    if (!state.hidden.has(clone)) {
      const saved   = {visible: clone.visible};
      saved.destroy = clone.connect('destroy', () => state.hidden.delete(clone));
      state.hidden.set(clone, saved);
    }
    clone.visible = false;
  }
  syncDesktop(group, explode = null) {
    const state = this._groups.get(group);
    if (!state) return;
    if (explode !== null) state.explode = explode;
    explode       = state.explode ?? 0;
    const records = [
      ...state.overlay._windowRecords,
      ...group._workspaceGroups.flatMap(f => f._windowRecords)
    ];
    const byWindow = new Map();
    for (const record of records) {
      const window = record.windowActor.meta_window;
      if (!window || !this._windows.has(window) ||
          window === state.overlay._movingWindow ||
          window.get_window_type() === Meta.WindowType.DESKTOP)
        continue;
      // Shell's own stationary group already handles pinned windows and
      // the moving window. A separate proxy is needed only for membership
      // changes since the animation's record snapshot was taken.
      const onOverlay = record.clone.get_parent() === state.overlay;
      if (onOverlay && window.is_on_all_workspaces()) {
        if (!state.hidden.has(record.clone) && !window.showing_on_its_workspace())
          this._hide(state, record.clone);
        if (!state.hidden.has(record.clone)) continue;
        record.clone.visible =
          state.hidden.get(record.clone).visible && window.showing_on_its_workspace();
      } else if (onOverlay || window.is_on_all_workspaces() || state.clones.has(window)) {
        this._hide(state, record.clone);
        if (!byWindow.has(window)) byWindow.set(window, record);
      }
    }
    for (const [window, record] of byWindow) {
      const pinned = window.is_on_all_workspaces();
      const faces  = group._workspaceGroups;
      const face =
        pinned ? state.overlay : faces.find(f => f._workspace === window.get_workspace());
      let clone = state.clones.get(window);
      if (!clone) {
        clone = new Clutter.Clone({source: record.windowActor, reactive: false});
        state.clones.set(window, clone);
      }
      clone.set_position(record.clone.x, record.clone.y);
      if (face && clone.get_parent() !== face) {
        clone.get_parent()?.remove_child(clone);
        face.add_child(clone);
      }
      clone.visible = !!face && window.showing_on_its_workspace();
      if (pinned) clone.translation_z = 0;
    }
    for (const [window, clone] of state.clones)
      if (!byWindow.has(window)) {
        clone.destroy();
        state.clones.delete(window);
      }
    // Native groups manage their own stacking unless a window changed groups.
    if (!state.clones.size) return;
    const ranks = new Map(state.order.map((a, i) => [a, i + 1]));
    for (const face of [state.overlay, ...group._workspaceGroups]) {
      const visible =
        face._windowRecords.filter(r => r.clone.visible && r.clone.get_parent() === face)
          .map(r => ({actor: r.clone, source: r.windowActor}));
      for (const [window, clone] of state.clones)
        if (clone.get_parent() === face)
          visible.push({actor: clone, source: window.get_compositor_private()});
      visible.sort((a, b) => (ranks.get(a.source) || 0) - (ranks.get(b.source) || 0));
      let below = face._background ?? null;
      for (const {actor, source} of visible) {
        actor.translation_z = face === state.overlay ?
          0 :
          explode * (ranks.get(source) || 0) / Math.max(1, state.order.length);
        if (below)
          face.set_child_above_sibling(actor, below);
        else
          face.set_child_below_sibling(actor, null);
        below = actor;
      }
      if (face !== state.overlay && explode > 0.001)
        this._owner._depthSortWindowActors(face.get_children(), group._monitor.index);
    }
  }
  releaseDesktop() {
    for (const [group, state] of this._groups) {
      group.disconnect(state.destroy);
      for (const {face, descriptor, wrapper} of state.membership)
        if (face._shouldShowWindow === wrapper) {
          if (descriptor)
            Object.defineProperty(face, '_shouldShowWindow', descriptor);
          else
            delete face._shouldShowWindow;
        }
      for (const [clone, saved] of state.hidden) {
        clone.disconnect(saved.destroy);
        clone.visible = saved.visible;
      }
      for (const clone of state.clones.values()) clone.destroy();
      state.hidden.clear();
      state.clones.clear();
    }
    this._groups.clear();
  }
  destroy() {
    this._enabled = false;
    this.resetViews();
    this._unbindTasks();
    this._targets = null;
    if (this._later) global.compositor.get_laters().remove(this._later);
    this._later = 0;
    this.releaseDesktop();
    for (const {object, name, wrapper, original} of this._patches)
      if (object[name] === wrapper) object[name] = original;
    this._syncOverview();
    for (const [object, id] of this._signals) object.disconnect(id);
    for (const [window, ids] of this._windows)
      for (const id of ids) window.disconnect(id);
    this._signals = [];
    this._windows.clear();
    this._affected.clear();
    this._patches = [];
    this._dragged = this._owner = null;
  }
}
