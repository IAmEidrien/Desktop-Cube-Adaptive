// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

function load(file, names, globals = {}) {
  const code = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/export (class|function|const|var)/g, '$1');
  return vm.runInNewContext(`(()=>{${code}; return {${names.join(',')}};})()`, globals);
}
const policy = load('src/spatialPolicy.js', ['SIDES', 'oppositeSide', 'atEdge', 'spatialGrid']);
class Signals {
  handlers = new Map(); next = 1;
  connect(name, fn) {const id = this.next++; this.handlers.set(id, {name, fn}); return id;}
  disconnect(id) {assert.ok(this.handlers.delete(id));}
  emit(name, ...args) {
    for (const {name: signal, fn} of [...this.handlers.values()])
      if (signal === name) fn(this, ...args);
  }
}
function fixture({animated = false} = {}) {
  const settings = new Signals();
  const values = {'spatial-overview': true, 'spatial-auto-edge': true, 'spatial-edge': 'top', 'spatial-edge-delay-ms': 100};
  settings.get_boolean = key => values[key]; settings.get_string = key => values[key]; settings.get_uint = key => values[key];
  const overview = new Signals(), state = new Signals(), manager = new Signals(); manager.lookup = () => null;
  const layout = new Signals(); layout.monitors = [{x: -1000, y: -800, width: 1000, height: 800}, {x: 0, y: 0, width: 1200, height: 800}];
  const fit = {value: 0, remove_transition() {}};
  class Adjustment extends Signals {
    constructor(params) {
      super();
      Object.assign(this, params);
    }
    get value() { return this._value; }
    set value(value) {
      if (value === this._value) return;
      this._value = value;
      for (const {name, fn} of this.handlers.values())
        if (name === 'notify::value') fn();
    }
    remove_transition() { this.transition = null; }
    ease(target, params) {
      assert.equal(params.duration, 250);
      assert.ok(this.actor);
      this.transition = {from: this.value, target, params};
      if (!animated) this.advance(1);
    }
    advance(fraction) {
      const transition = this.transition;
      this.value = transition.from + (transition.target - transition.from) * fraction;
      if (fraction === 1) {
        this.transition = null;
        transition.params.onComplete?.();
      }
    }
  }
  overview._overview = {controls: {_stateAdjustment: state, _workspacesDisplay: {_fitModeAdjustment: fit, queue_relayout() {}}}};
  let blocks = 0, refreshes = 0, next = 1;
  const sources = new Map(), monitors = new Set();
  const GLib = {PRIORITY_DEFAULT: 0, PRIORITY_DEFAULT_IDLE: 200, SOURCE_REMOVE: false,
    timeout_add(_priority, _ms, callback) {const id = next++; sources.set(id, callback); return id;},
    idle_add(_priority, callback) {const id = next++; sources.set(id, callback); return id;},
    source_remove(id) {assert.ok(sources.delete(id));}};
  const Main = {overview, layoutManager: layout, extensionManager: manager,
    wm: {_workspaceTracker: {blockUpdates() {blocks++;}, unblockUpdates() {blocks--;}}}};
  const owner = {_settings: settings, _isAppGridActive: () => false,
    _queueOverviewCubeUpdate() {}, _syncOverviewGestureInput() {}, _refreshEdgeSwitchBarriers() {refreshes++;}};
  const {SpatialOverview} = load('src/SpatialOverview.js', ['SpatialOverview'], {
    ...policy, Gio: {}, GLib, Main,
    Clutter: {AnimationMode: {EASE_IN_OUT_QUAD: 0}, Clone: class {
      constructor(params) { Object.assign(this, params); }
    }},
    Shell: {util_set_hidden_from_pick(actor, hidden) { actor.hiddenFromPick = hidden; }},
    St: {Adjustment, ThemeContext: {get_for_stage: () => ({scale_factor: 1})}},
    DND: {DragMotionResult: {CONTINUE: 0}, addDragMonitor: m => monitors.add(m), removeDragMonitor: m => assert.ok(monitors.delete(m))},
    global: {stage: {}, workspace_manager: new Signals()},
  });
  const spatial = new SpatialOverview(owner);
  const fire = () => {const [id, fn] = sources.entries().next().value; sources.delete(id); fn();};
  return {spatial, owner, settings, values, fit, overview, display: overview._overview.controls._workspacesDisplay, layout, manager, sources, monitors, fire, blocks: () => blocks, refreshes: () => refreshes};
}
test('opposite edges and negative/offset monitor boundaries are correct', () => {
  for (const [side, result] of [['top','bottom'],['right','left'],['bottom','top'],['left','right']]) assert.equal(policy.oppositeSide(side), result);
  assert.equal(policy.oppositeSide('unknown'), 'top');
  const monitor = {x: -1000, y: -800, width: 1000, height: 800};
  assert.ok(policy.atEdge(-999, -400, monitor, 'left', 24));
  assert.ok(policy.atEdge(-500, -799, monitor, 'top', 24));
  assert.equal(policy.atEdge(0, -400, monitor, 'right', 24), false);
  assert.equal(policy.atEdge(-500, -400, monitor, 'top', 24), false);
});
test('effective dock position wins over saved settings and follows each monitor', () => {
  const f = fixture();let position = 0;
  f.manager.lookup = id => id.startsWith('dash-to-dock-adaptive') ? {state: 1} : null;
  f.spatial._modules.set('dash-to-dock-adaptive@eidrien.local', {dockManager: {getDockByMonitor: i => i === 0 ? {position} : null}});
  assert.equal(f.spatial.edge(0), 'bottom');position = 1;assert.equal(f.spatial.edge(0), 'left');
  assert.equal(f.spatial.edge(1), 'top');
  f.values['spatial-auto-edge'] = false;f.values['spatial-edge'] = 'right';assert.equal(f.spatial.edge(0), 'right');f.spatial.destroy();
});
test('edge dwell cancels on leaving the zone and rejects a stale dock side', () => {
  const f = fixture();let side = 'bottom';f.spatial.dockSide = () => side;
  f.spatial.begin({});f.spatial.motion(500, 1);assert.equal(f.sources.size, 1);
  f.spatial.motion(500, 300);assert.equal(f.sources.size, 0);
  f.spatial.motion(500, 1);side = 'left';f.fire();assert.equal(f.spatial.active, false);
  f.spatial.end();assert.equal(f.monitors.size, 0);f.spatial.destroy();
});
test('spread and cancellation preserve fit state, balance tracking and remove sources', () => {
  const f = fixture();f.spatial.begin({});f.spatial.show(1);assert.equal(f.fit.value, 1);assert.equal(f.blocks(), 1);
  f.spatial.end();assert.equal(f.sources.size, 1);f.fire();
  assert.equal(f.fit.value, 0);assert.equal(f.blocks(), 0);assert.equal(f.monitors.size, 0);assert.equal(f.spatial.active, false);
  f.spatial.begin({});f.spatial.show(1);f.spatial.destroy();assert.equal(f.fit.value, 0);assert.equal(f.blocks(), 0);assert.equal(f.sources.size, 0);
});
test('disabled feature and app grid do not begin; grid entry keeps its fit-all state', () => {
  const f = fixture();f.values['spatial-overview'] = false;f.spatial.begin({});assert.equal(f.spatial.dragging, false);
  f.values['spatial-overview'] = true;f.owner._isAppGridActive = () => true;f.spatial.begin({});assert.equal(f.spatial.dragging, false);
  f.owner._isAppGridActive = () => false;f.spatial.begin({});f.spatial.show(0);
  f.owner._isAppGridActive = () => true;f.spatial.reset();assert.equal(f.fit.value, 1);f.spatial.destroy();
});
test('idle app-grid notifications do not recursively request more overview updates', () => {
  const f = fixture();let updates = 0;
  f.owner._isAppGridActive = () => true;
  f.owner._queueOverviewCubeUpdate = () => {if (++updates > 1) throw Error('recursive update'); f.spatial.end();};
  f.spatial.end();assert.equal(updates, 0);f.spatial.destroy();assert.equal(updates, 0);
});
test('secondary monitor fit bounds and a V-Shell app-grid fit policy are restored', () => {
  const f = fixture();
  const secondary = {value: 0, upper: 0, remove_transition() {}, ease(value) {this.value = value;}};
  const display = {_fitModeAdjustment: f.fit, _workspacesViews: [{_workspacesView: {_fitModeAdjustment: secondary}}],
    _getFitModeForState: () => 0, queue_relayout() {}};
  Object.assign(f.display, display);
  f.spatial.begin({});f.spatial.show(1);
  assert.equal(secondary.upper, 1);assert.equal(secondary.value, 1);
  f.owner._isAppGridActive = () => true;f.spatial.reset();
  assert.equal(f.fit.value, 0);assert.equal(secondary.value, 0);assert.equal(secondary.upper, 0);
  f.spatial.destroy();
});

test('peer lifecycle brackets nested rebuilds and restores inherited methods', () => {
  const {PeerLifecycle} = load('src/PeerLifecycle.js', ['PeerLifecycle']);
  const events = [];
  class Peer {
    _updateOverrides() { events.push('update'); this._repairOverrides(); }
    _repairOverrides() { events.push('repair'); }
    disable() { events.push('disable'); }
  }
  const peer = new Peer(), original = peer._updateOverrides;
  const bridge = new PeerLifecycle(peer, n => events.push(`before:${n}`), n => events.push(`after:${n}`));
  peer._updateOverrides();
  assert.deepEqual(events, ['before:_updateOverrides','update','repair','after:_updateOverrides']);
  const retained = peer._updateOverrides;
  bridge.destroy();
  assert.equal(peer._updateOverrides, original);
  assert.equal(Object.hasOwn(peer,'_updateOverrides'), false);
  events.length = 0;retained.call(peer);
  assert.deepEqual(events,['update','repair']);
});

test('effective workspace policy never writes settings and restores local ownership', () => {
  const {WorkspacePolicy}=load('src/WorkspacePolicy.js',['WorkspacePolicy']);
  const local=new Signals(), peer=new Signals();let changes=0;
  local.get_boolean=k=>k==='hide-empty-workspace';
  peer.get_boolean=k=>k==='ws-switcher-wraparound';
  const policy=new WorkspacePolicy(local,()=>changes++);
  assert.equal(policy.get('hide-empty-workspace'),true);
  policy.setPeer(peer);
  assert.equal(policy.owned,true);
  assert.equal(policy.get('hide-empty-workspace'),false);
  assert.equal(policy.get('allow-workspace-looping'),true);
  assert.equal(peer.handlers.size,2);
  policy.setPeer(null);
  assert.equal(peer.handlers.size,0);
  assert.equal(policy.get('hide-empty-workspace'),true);
  policy.destroy();assert.equal(changes,2);
});

test('sticky presentation chooses exactly the active face without changing membership', () => {
  const {stickyOnFace}=load('src/StickyPresentation.js',['stickyOnFace']);
  for(const active of [0,1,2])assert.deepEqual([0,1,2].filter(i=>stickyOnFace(true,i,active)),[active]);
  assert.equal(stickyOnFace(false,1,0),true);
  assert.equal(stickyOnFace(true,null,0),true);
});

test('a new drag reverses folding from its current value and releases every lease', () => {
  const f = fixture({animated: true});
  const {spatial} = f;
  spatial.begin({});
  spatial.show(1);
  spatial._spread.advance(0.6);
  assert.equal(f.fit.value, 0.6);
  spatial.end();
  f.fire();
  spatial._spread.advance(0.5);
  assert.equal(f.fit.value, 0.3);
  spatial.begin({});
  spatial.show(1);
  assert.equal(spatial._spread.transition.from, 0.3);
  assert.equal(f.blocks(), 1);
  spatial._spread.advance(1);
  spatial.end();
  f.fire();
  spatial._spread.advance(1);
  assert.equal(f.fit.value, 0);
  assert.equal(f.blocks(), 0);
  assert.equal(f.monitors.size, 0);
  assert.equal(spatial.active, false);
  spatial.destroy();
});

test('carousel accepts bare Overview workspace surfaces without picking windows or controls', () => {
  class Workspace {}
  const box = parent => ({get_parent: () => parent});
  const workspace = new Workspace();
  const group = box(null);
  const background = box(workspace);
  const container = box(workspace);
  const window = box(container);
  const search = box(null);
  const view = box(null);
  const secondary = box(null);
  const display = Object.assign(box(null), {_workspacesViews: [view, {_workspacesView: secondary}]});
  const controls = Object.assign(box(null), {_workspacesDisplay: display});
  const overview = Object.assign(box(group), {controls});
  const {isOverviewDragSource} = load('src/DragGesture.js', ['isOverviewDragSource'], {
    Workspace, GObject: {
      Object: class {},
      ParamSpec: {double() {}, boolean() {}}, ParamFlags: {},
      registerClass: (_props, klass) => klass,
    },
  });
  for (const source of [group, background, container, display, view, secondary])
    assert.equal(isOverviewDragSource(source, group, overview), true);
  for (const source of [window, search])
    assert.ok(!isOverviewDragSource(source, group, overview));
});

test('spatial cancellation leaves the drag source allocated through native snapback', () => {
  const f = fixture();
  const window = {};
  const preview = Object.assign(new Signals(), {
    metaWindow: window, inDrag: true, opacity: 190,
    get_transformed_size: () => [1920, 1080],
    get_transformed_extents: () => ({size: {width: 220, height: 130}}),
    allocation: {get_width: () => 220, get_height: () => 130},
    _draggable: {_dragActorMaxSize: 256},
  });
  preview._delegate = preview;
  f.display._workspacesViews = [{_workspaces: [{_windows: [preview]}]}];
  f.overview.emit('window-drag-begin', window);
  assert.equal(preview.getDragActorSource(), preview);
  const clone = preview.getDragActor();
  assert.equal(clone.source, preview);
  assert.equal(clone.width, 220);
  assert.equal(clone.height, 130);
  assert.equal(preview._draggable._dragActorMaxSize, undefined);
  assert.equal(preview.opacity, 0);
  assert.equal(preview.hiddenFromPick, true);
  preview.opacity = 210;
  preview.emit('notify::opacity');
  assert.equal(preview.opacity, 0);
  // The simulated view only supplies a native preview and its membership.
  f.display._workspacesViews = [];
  f.spatial.show(0);
  f.overview.emit('window-drag-cancelled', window);
  assert.equal(f.spatial.active, true);
  assert.equal(f.sources.size, 0);
  assert.equal(preview.opacity, 0);
  f.overview.emit('window-drag-end', window);
  assert.equal(preview.opacity, 210);
  assert.equal(preview._draggable._dragActorMaxSize, 256);
  assert.equal(preview.hiddenFromPick, false);
  assert.equal(preview.handlers.size, 0);
  assert.equal(preview.getDragActor, undefined);
  assert.equal(preview.getDragActorSource, undefined);
  f.fire();
  assert.equal(f.spatial.active, false);
  f.spatial.destroy();
});

test('minimized exclusion follows exact task objects and fails open without a peer', () => {
  const {representedMinimized} = load('src/StickyPresentation.js', ['representedMinimized']);
  const a = {minimized: true}, b = {minimized: true};
  const targets = new Set([a]);
  assert.ok(representedMinimized(a, targets));
  assert.ok(!representedMinimized(b, targets));
  a.minimized = false;
  assert.ok(!representedMinimized(a, targets));
  targets.clear();
  a.minimized = true;
  assert.ok(!representedMinimized(a, targets));
});

test('pinned preview endpoints follow scroll position through jumps and reversals', () => {
  const {segment} = load('src/StickyPresentation.js', ['segment']);
  for (const value of [-0.1, 0, 0.25, 0.85, 2.4, 1.4, 0.25, 3.2]) {
    const {from, to, t} = segment(value, 4);
    assert.ok(from >= 0 && to <= 3 && to - from <= 1);
    assert.equal(from + t, Math.max(0, Math.min(value, 3)));
  }
});

test('spatial cells fit projected bounds without shrinking native layouts', () => {
  for (const count of [2, 4, 6, 12, 20]) {
    for (const vertical of [false, true]) for (const rtl of [false, true]) {
      const {spacing, scale, cells} = policy.spatialGrid(1200, 600, 2, count, vertical, rtl);
      const span = vertical ? 600 : 1200;
      const size = (span - spacing * (count + 1)) / count;
      assert.ok(Math.abs(size - span) < 0.01);
      const boxes = cells.map(({x, y}, i) => {
        const center = spacing + size / 2 + (rtl ? count - 1 - i : i) * (size + spacing);
        return [x + (vertical ? 600 : center), y + (vertical ? center : 300)];
      });
      assert.ok(scale >= 0.9 / Math.ceil(Math.sqrt(count)));
      for (const [i, [x, y]] of boxes.entries()) {
        assert.ok(x >= 600 * scale && x <= 1200 - 600 * scale);
        assert.ok(y >= 300 * scale && y <= 600 - 300 * scale);
        for (const [a, b] of boxes.slice(i + 1))
          assert.ok(Math.abs(x - a) >= 1200 * scale || Math.abs(y - b) >= 600 * scale);
      }
    }
  }
});

test('foreground survives ordinary restacks and both face handoffs without moving DND', () => {
  let order;
  const {StickyPresentation} = load('src/StickyPresentation.js', ['StickyPresentation'], {
    global: {display: {sort_windows_by_stacking: () => order}},
  });
  const policy = Object.create(StickyPresentation.prototype);
  policy._raised = new WeakSet();
  policy._affected = new Set([1]);
  policy._segments = new WeakMap();
  const children = [];
  const parent = {
    set_child_above_sibling(p, above) {
      assert.equal(above, null);
      children.splice(children.indexOf(p), 1);
      children.push(p);
    },
    set_child_below_sibling(p, above) {
      children.splice(children.indexOf(p), 1);
      children.splice(children.indexOf(above), 0, p);
    },
  };
  const make = sticky => ({
    metaWindow: {is_on_all_workspaces: () => sticky},
    get_parent: () => parent,
    get_next_sibling() { return children[children.indexOf(this) + 1] ?? null; },
  });
  const a = make(true), b = make(true), normal = make(false), drag = make(true);
  drag.inDrag = true;
  const view = {set_child_above_sibling(f) { this.front = f; }};
  const face = {_container: parent, _windows: [a,b,normal,drag],
    get_parent: () => view, get_next_sibling: () => ({})};
  for (const [t, low, high] of [[0.49,a,b],[0.5,b,a],[0.51,a,b],[0.3,b,a]]) {
    children.splice(0, children.length, high, drag, low, normal);
    order = [low.metaWindow, high.metaWindow];
    view.front = null;
    policy._segments.set(view, {a: face, b: {}, t});
    policy._foreground(face);
    assert.deepEqual(children, [drag, normal, low, high]);
    assert.equal(view.front, t < 0.5 ? face : null);
  }
});

test('task snapshots recover after rebase, reject stale delivery and fail open', () => {
  let peer, idle, stops = 0;
  const {StickyPresentation, representedMinimized} = load('src/StickyPresentation.js',
    ['StickyPresentation','representedMinimized'], {
      Main: {extensionManager: {lookup: () => peer}},
      GLib: {idle_add(_, fn) { idle = fn; return 1; }, source_remove() { idle = null; }},
    });
  const a = {minimized:true}, b = {minimized:true};
  const policy = Object.assign(Object.create(StickyPresentation.prototype), {
    _enabled:true, _windows:new Map([[a,1],[b,2]]), _affected:new Set(), queue() {},
  });
  const subscribe = (method, snapshot) => {
    let publish;
    peer = {state:1, stateObj:{[method](fn) {
      publish = fn;
      fn(snapshot);
      return () => stops++;
    }}};
    return () => publish;
  };
  const old = subscribe('watchDisplayedWindows', [a]);
  policy._bindTasks();
  assert.ok(representedMinimized(a, policy._targets));
  const current = subscribe('watchRestorableWindows', []);
  policy._affected.clear();
  policy._bindTasks();
  old()([b]);
  assert.equal(policy._targets.size, 0);
  assert.ok(policy._affected.has(a));
  current()([b]);
  assert.ok(policy._affected.has(b));
  current()(null);
  assert.equal(policy._targets, null);
  assert.equal(representedMinimized(b, policy._targets), false);
  subscribe('watchRestorableWindows', [a]);
  idle();
  assert.ok(policy._targets.has(a));
  assert.equal(stops, 2);
  peer.stateObj.watchRestorableWindows = fn => { fn([b]); return null; };
  policy._bindTasks();
  assert.equal(policy._targets, null);
  peer.stateObj.watchRestorableWindows = () => () => stops++;
  policy._bindTasks();
  assert.equal(stops, 4);
  assert.equal(policy._targets, null);
});
