// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {atEdge, oppositeSide, SIDES, spatialGrid} from './spatialPolicy.js';

const DOCKS = [
  'dash-to-dock-adaptive@eidrien.local', 'dash-to-dock@micxgx.gmail.com',
  'ubuntu-dock@ubuntu.com'
];

const TRANSITION_MS = 250;

// The existing workspace actors are the drop targets. Cube delegates their
// geometry to the underlying GNOME/V-Shell layout during the temporary spread.
export class SpatialOverview {
  constructor(owner) {
    this._owner    = owner;
    this._settings = owner._settings;
    this._signals  = [];
    this._modules  = new Map();
    this._faces    = new Map();
    this._grids    = new WeakMap();
    this._revealed = new Map();
    this._connect(Main.overview, 'window-drag-begin',
                  (_overview, window) => this.begin(window));
    this._connect(Main.overview, 'window-drag-end', () => this.end());
    // Native DND emits drag-end after its snapback animation. Keep the
    // expanded layout in place until the drag actor reaches its source.
    this._connect(Main.overview, 'window-drag-cancelled', () => this._cancelEdge());
    this._connect(Main.overview, 'hiding', () => this.reset());
    this._connect(Main.overview, 'hidden', () => this._releaseFaces());
    this._connect(Main.layoutManager, 'monitors-changed', () => this.reset());
    this._connect(Main.extensionManager, 'extension-state-changed',
                  () => this._loadDocks());
    this._connect(this._settings, 'changed::spatial-overview', () => this.end());
    this._connect(Main.overview._overview.controls._stateAdjustment, 'notify::value',
                  () => {
                    if (this._owner._isAppGridActive()) this.reset();
                  });
    this._loadDocks();
  }

  get dragging() {
    return !!this._dragging;
  }
  get active() {
    return !!this._engaged;
  }

  get progress() {
    return this._spread?.value ?? 0;
  }

  _connect(object, signal, callback) {
    this._signals.push([object, object.connect(signal, callback)]);
  }

  async _loadDocks() {
    const generation = this._dockGeneration = (this._dockGeneration ?? 0) + 1;
    const modules                           = new Map();
    for (const uuid of DOCKS) {
      const info = Main.extensionManager.lookup(uuid);
      if (info?.state !== 1) continue;
      try {
        modules.set(
          uuid,
          await import(Gio.File.new_for_path(`${info.path}/extension.js`).get_uri()));
      } catch (_error) {
        // Settings and the native dash remain available as fallbacks.
      }
    }
    if (!this._destroyed && generation === this._dockGeneration) this._modules = modules;
  }

  dockSide(monitorIndex) {
    for (const uuid of DOCKS) {
      const info = Main.extensionManager.lookup(uuid);
      if (info?.state !== 1) continue;
      const manager = this._modules.get(uuid)?.dockManager;
      const dock    = manager?.getDockByMonitor?.(monitorIndex);
      if (dock && SIDES[dock.position]) return SIDES[dock.position];
      // A missing per-monitor dock is not the main dock on another monitor.
      if (manager?.getDockByMonitor) continue;
      try {
        const settings = info.stateObj?.getSettings();
        const side     = settings?.get_enum('dock-position');
        if (SIDES[side]) return SIDES[side];
      } catch (_error) { /* An unrelated extension may use another schema. */
      }
    }
    const dash    = Main.overview.dash;
    const monitor = Main.layoutManager.monitors[monitorIndex];
    if (dash?.mapped && monitor) {
      const [x, y] = dash.get_transformed_position();
      const [w, h] = dash.get_transformed_size();
      const cx = x + w / 2, cy = y + h / 2;
      if (cx >= monitor.x && cx < monitor.x + monitor.width && cy >= monitor.y &&
          cy < monitor.y + monitor.height) {
        const distances = [
          cy - monitor.y, monitor.x + monitor.width - cx, monitor.y + monitor.height - cy,
          cx - monitor.x
        ];
        return SIDES[distances.indexOf(Math.min(...distances))];
      }
    }
    return null;
  }

  edge(monitorIndex) {
    const dock =
      this._settings.get_boolean('spatial-auto-edge') && this.dockSide(monitorIndex);
    return dock ? oppositeSide(dock) : this._settings.get_string('spatial-edge');
  }

  begin(window) {
    if (this._destroyed || !this._settings.get_boolean('spatial-overview') ||
        this._owner._isAppGridActive())
      return;
    this._restoreDragPreview();
    this._stopDrag();
    if (this._engaged && this._target !== 0) this._animate(0);
    this._dragging = true;
    this._window   = window;
    this._keepDragPreviewInLayout(window);
    this._owner._syncOverviewGestureInput();
    this._owner._refreshEdgeSwitchBarriers?.();
    this._monitor = {
      dragMotion: event => {
        this.motion(event.x, event.y);
        return DND.DragMotionResult.CONTINUE;
      },
    };
    DND.addDragMonitor(this._monitor);
  }

  grid(view, box = null) {
    if (!this._engaged || !view._workspaces.length) return null;
    // The fit adjustment can invalidate view allocation before the cube
    // update. Use the most recent fit-all box until Shell allocates again.
    if (!box && this._grids.has(view)) return this._grids.get(view);
    const [width, height] = (box ?? view.allocation).get_size();
    const vertical        = global.workspace_manager.layout_rows === -1;
    const rtl             = view.text_direction === Clutter.TextDirection.RTL;
    const [, natural] = view._workspaces[0].get_preferred_width(height);
    const grid = spatialGrid(width, height, natural / height, view._workspaces.length,
                             vertical, rtl);
    if (grid) this._grids.set(view, grid);
    return grid;
  }

  _keepDragPreviewInLayout(window) {
    const display = Main.overview._overview.controls._workspacesDisplay;
    for (const outer of display._workspacesViews ?? []) {
      const view       = outer._workspacesView ?? outer;
      const workspaces = view._workspaces ?? (view._workspace ? [view._workspace] : []);
      for (const workspace of workspaces) {
        const preview = workspace._windows.find(w => w.metaWindow === window && w.inDrag);
        if (!preview || preview._delegate !== preview || preview.getDragActor ||
            preview.getDragActorSource)
          continue;

        // GNOME otherwise reparents the very actor WorkspaceLayout still
        // allocates. Give native DND a separate actor and keep its source
        // available for geometry, including when it has to snap back.
        const saved     = {preview, opacity: null};
        saved.dragActor = () => {
          // Hiding preview chrome can invalidate layout during drag-begin.
          // get_transformed_size() then substitutes the natural window size.
          // Extents project the last actual allocation even in that interval.
          const {width, height} = preview.get_transformed_extents().size;
          const size            = (value, fallback) =>
            Number.isFinite(value) && value > 0 ? value : fallback;
          const clone = new Clutter.Clone({
            source: preview,
            width: size(width, preview.allocation.get_width()),
            height: size(height, preview.allocation.get_height()),
          });
          // Native DND normally shrinks even an already scaled preview to
          // a fixed maximum. This actor is already in stage coordinates.
          const drag = preview._draggable;
          if (drag?._dragActorMaxSize !== undefined) {
            saved.maximum          = drag._dragActorMaxSize;
            drag._dragActorMaxSize = undefined;
          }
          saved.opacity        = preview.opacity;
          saved.opacityChanged = preview.connect('notify::opacity', () => {
            // The layout can change opacity while animating a minimized preview.
            if (preview.opacity !== 0) {
              saved.opacity   = preview.opacity;
              preview.opacity = 0;
            }
          });
          preview.opacity      = 0;
          Shell.util_set_hidden_from_pick(preview, true);
          return clone;
        };
        saved.dragSource = ()      => preview;
        saved.destroy               = preview.connect('destroy', () => {
          if (this._dragPreview === saved) this._dragPreview = null;
        });
        preview.getDragActor        = saved.dragActor;
        preview.getDragActorSource  = saved.dragSource;
        this._dragPreview           = saved;
        return;
      }
    }
  }

  _restoreDragPreview() {
    const saved       = this._dragPreview;
    this._dragPreview = null;
    if (!saved || saved.preview._destroyed) return;

    const {preview, opacity} = saved;
    preview.disconnect(saved.destroy);
    if (saved.maximum !== undefined && preview._draggable &&
        preview._draggable._dragActorMaxSize === undefined)
      preview._draggable._dragActorMaxSize = saved.maximum;
    if (preview.getDragActor === saved.dragActor) delete preview.getDragActor;
    if (preview.getDragActorSource === saved.dragSource)
      delete preview.getDragActorSource;
    if (opacity !== null) {
      preview.disconnect(saved.opacityChanged);
      if (preview.opacity === 0) preview.opacity = opacity;
      Shell.util_set_hidden_from_pick(preview, false);
    }
  }

  motion(x, y) {
    if (!this._dragging) return;
    if (this._engaged && this._target === 1) return;
    const index = Main.layoutManager.monitors.findIndex(
      m => x >= m.x && y >= m.y && x < m.x + m.width && y < m.y + m.height);
    if (index < 0) return this._cancelEdge();
    const side  = this.edge(index);
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    if (!atEdge(x, y, Main.layoutManager.monitors[index], side, 24 * scale)) {
      this._cancelEdge();
      return;
    }
    const key = `${index}:${side}`;
    if (this._edgeKey === key) return;
    this._cancelEdge();
    this._edgeKey   = key;
    this._edgeTimer = GLib.timeout_add(
      GLib.PRIORITY_DEFAULT, this._settings.get_uint('spatial-edge-delay-ms'), () => {
        this._edgeTimer = 0;
        if (this._dragging && side === this.edge(index)) this.show(index);
        return GLib.SOURCE_REMOVE;
      });
  }

  _cancelEdge() {
    if (this._edgeTimer) GLib.source_remove(this._edgeTimer);
    this._edgeTimer = 0;
    this._edgeKey   = null;
  }

  show(monitorIndex) {
    if (!this._dragging || this._target === 1 || this._owner._isAppGridActive()) return;
    this._monitorIndex = monitorIndex;
    if (!this._engaged) {
      this._display = Main.overview._overview.controls._workspacesDisplay;
      // Newer Shell versions skip ease() if the adjustment has no mapped actor.
      this._spread       = new St.Adjustment({
        actor: this._display,
        lower: 0,
        upper: 1,
        value: 0,
            });
      this._spreadSignal = this._spread.connect('notify::value', () => this.refresh());
      const adjustments  = new Set([this._display._fitModeAdjustment]);
      for (const view of this._display._workspacesViews ?? []) {
        const fit = (view._workspacesView ?? view)._fitModeAdjustment;
        if (fit) adjustments.add(fit);
      }
      this._fits             = [...adjustments].map(adjustment => ({
                                          adjustment,
                                          value: adjustment.value,
                                          upper: adjustment.upper,
                                        }));
      this._engaged          = true;
      this._workspaceTracker = Main.wm._workspaceTracker;
      this._workspaceTracker.blockUpdates();
      for (const {adjustment} of this._fits) {
        adjustment.remove_transition('value');
        if (adjustment.upper < 1) adjustment.upper = 1;
      }
    }
    this._animate(1);
  }

  refresh() {
    if (!this._engaged) return;
    const updated = new Set();
    for (const {adjustment, value} of this._fits) {
      const fit = value + (1 - value) * this.progress;
      if (fit !== adjustment.value) {
        updated.add(adjustment);
        adjustment.value = fit;
      }
    }

    // A view with an already matching fit value still needs cube transforms.
    // The actual Overview state is left alone throughout the animation.
    for (const outer of this._display._workspacesViews ?? []) {
      const view = outer._workspacesView ?? outer;
      if (view._workspaces && !updated.has(view._fitModeAdjustment))
        view._updateWorkspacesState();
    }
    this._display.queue_relayout();
  }

  _animate(target) {
    this._target = target;
    this._spread.remove_transition('value');
    if (this.progress === target) {
      if (target === 0) this._releaseLayout();
      return;
    }
    // Shell's St.Adjustment.ease() applies St.Settings.slow_down_factor
    // (including V-Shell's modifier) and the system animation preference.
    const spread = this._spread;
    spread.ease(target, {
      duration: TRANSITION_MS,
      mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
      onComplete: () => {
        if (spread === this._spread && target === 0 && this._target === 0)
          this._releaseLayout();
      },
    });
  }

  revealFace(workspace, progress) {
    let entry = this._revealed.get(workspace);
    if (!entry) {
      entry = {
        opacity: workspace.opacity,
        destroy: workspace.connect('destroy', () => this._revealed.delete(workspace)),
      };
      this._revealed.set(workspace, entry);
    }
    workspace.opacity = Math.round(entry.opacity * progress);
  }

  restoreFaceOpacity(workspace) {
    const entry = this._revealed.get(workspace);
    if (!entry) return;
    this._revealed.delete(workspace);
    workspace.disconnect(entry.destroy);
    workspace.opacity = entry.opacity;
  }

  presentFace(workspace, wallpaperOpacity, spread) {
    const useSurface = wallpaperOpacity === 0 && spread > 0;
    if (wallpaperOpacity > 0) {
      this.releaseFace(workspace);
      return;
    }

    let face = this._faces.get(workspace);
    if (!face) {
      // The click action is on the full-sized preview container. Its
      // reactive children (actual previews) remain independently pickable.
      // Shell's native DND uses PickMode.ALL and still finds the workspace.
      const reactive = [workspace, workspace._container, workspace._background].filter(
        actor => actor.reactive);
      const destroy = workspace.connect('destroy', () => this._faces.delete(workspace));
      face          = {reactive, destroy, surface: null};
      this._faces.set(workspace, face);
      for (const actor of reactive) actor.reactive = false;
    }

    if (useSurface && !face.surface) {
      face.surface = new St.Widget({
        style_class: 'desktop-cube-spatial-surface',
        reactive: false,
        can_focus: false,
        translation_z: 0.5,
      });
      face.surface.add_constraint(new Clutter.BindConstraint({
        source: workspace._background,
        coordinate: Clutter.BindCoordinate.ALL,
      }));
      Shell.util_set_hidden_from_pick(face.surface, true);
      workspace.insert_child_below(face.surface, workspace._container);
    } else if (!useSurface && face.surface) {
      face.surface.destroy();
      face.surface = null;
    }

    if (face.surface) face.surface.opacity = Math.round(255 * spread);
  }

  releaseFace(workspace) {
    const face = this._faces.get(workspace);
    if (!face) return;
    this._faces.delete(workspace);
    workspace.disconnect(face.destroy);
    face.surface?.destroy();
    for (const actor of face.reactive) actor.reactive = true;
  }

  _releaseFaces() {
    for (const workspace of this._faces.keys()) this.releaseFace(workspace);
  }

  end() {
    this._restoreDragPreview();
    if (!this._dragging && !this._edgeTimer) return;
    this._stopDrag();
    if (!this._engaged) {
      this._restoreInput();
      return;
    }
    // Native DND can emit end while acceptDrop still holds the picked actor.
    this._finishIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
      this._finishIdle = 0;
      if (this._engaged) this._animate(0);
      return GLib.SOURCE_REMOVE;
    });
  }

  _stopDrag() {
    if (this._finishIdle) GLib.source_remove(this._finishIdle);
    this._finishIdle = 0;
    this._cancelEdge();
    this._dragging = false;
    if (this._monitor) DND.removeDragMonitor(this._monitor);
    this._monitor = null;
    this._window  = null;
  }

  _restoreInput() {
    this._owner?._syncOverviewGestureInput();
    this._owner?._refreshEdgeSwitchBarriers?.();
  }

  _releaseLayout() {
    if (!this._engaged) return;
    for (const outer of this._display._workspacesViews ?? []) {
      const view = outer._workspacesView ?? outer;
      for (const face of view._workspaces ?? []) face.translation_y = 0;
    }
    this._grids   = new WeakMap();
    this._engaged = false;
    this._target  = null;
    this._spread.disconnect(this._spreadSignal);
    this._spread       = null;
    this._spreadSignal = 0;
    const appGrid      = this._owner._isAppGridActive();
    for (const {adjustment, value, upper} of this._fits) {
      const target     = appGrid ? (this._display._getFitModeForState?.(2) ?? 1) : value;
      adjustment.value = upper === undefined ? target : Math.min(target, upper);
      if (upper !== undefined) adjustment.upper = upper;
    }
    this._fits = null;
    for (const workspace of this._revealed.keys()) this.restoreFaceOpacity(workspace);
    this._releaseFaces();
    if (!this._destroyed) this._owner._queueOverviewCubeUpdate();
    this._display.queue_relayout();
    this._display = null;
    this._workspaceTracker?.unblockUpdates();
    this._workspaceTracker = null;
    this._restoreInput();
  }

  reset() {
    this._restoreDragPreview();
    this._stopDrag();
    this._target = null;
    this._spread?.remove_transition('value');
    this._releaseLayout();
    this._restoreInput();
  }

  destroy() {
    this._destroyed = true;
    this._dockGeneration++;
    if (this._finishIdle) GLib.source_remove(this._finishIdle);
    this._finishIdle = 0;
    for (const [object, id] of this._signals) object.disconnect(id);
    this._signals = [];
    this.reset();
    this._releaseFaces();
    this._modules.clear();
    this._owner = null;
  }
}
