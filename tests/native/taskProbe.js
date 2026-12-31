// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: MIT
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {getLoginManager} from 'resource:///org/gnome/shell/misc/loginManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export async function runTasks({root, cubeID, peerID, toggle, check, wait}) {
  const tasks = 'tasks-in-panel-adaptive@eidrien.local';
  if (GLib.getenv('TEST_VSHELL')) await toggle(peerID, true);
  await toggle(cubeID, true);
  const id = 'org.eidrien.CubeTasks';
  Gio.Subprocess.new(['gjs', '-m', `${root}/client.js`, id, '2'], 0);
  const clients = () => global.get_window_actors()
                          .map(a => a.meta_window)
                          .filter(w => w.title?.startsWith(id));
  for (let i = 0; i < 50 && clients().length !== 2; i++) await wait(100);
  const [a, b] = clients();
  check(a && b, 'two windows from one application');
  const home = a.get_workspace();
  a.minimize();
  b.minimize();
  await wait(400);
  Main.overview.show();
  await wait(850);
  const faces = () =>
    Main.overview._overview.controls._workspacesDisplay._workspacesViews.flatMap(
      v => (v._workspacesView ?? v)._workspaces ?? []);
  const count = w => faces().reduce(
    (n, f) => n +
      f._container.layout_manager._sortedWindows.filter(p => p.metaWindow === w).length,
    0);
  const both = () => count(a) === 1 && count(b) === 1;
  const neither = () => !count(a) && !count(b);
  check(both(), 'standalone minimized windows occupy layout slots');
  const dock = 'dash-to-dock-adaptive@eidrien.local';
  if (GLib.getenv('TEST_DOCK')) await toggle(dock, true);
  await toggle(tasks, true);
  const ext = () => Main.extensionManager.lookup(tasks).stateObj;
  const cube      = Main.extensionManager.lookup(cubeID).stateObj._sticky;
  const set = async (key, value) => {
    ext().settings.set_boolean(key, value);
    // Settings schedule TIP's idle refresh, followed by DC's resize later.
    // Both can span several frames under software rendering.
    await wait(350);
    for (let n = 0; n < 50 && (ext()._bar.refreshTimer || cube._later); n++)
      await wait(50);
  };
  await set('group-windows', false);
  check(neither() && a.minimized && b.minimized && home.list_windows().includes(a),
        'only presentation changes when both tasks are available');
  if (GLib.getenv('TEST_DOCK')) {
    const consumer = Main.extensionManager.lookup(dock).stateObj;
    check(consumer.displayedTaskWindows.has(a),
          'dock and cube consume the same task bar');
    const old = ext()._bar;
    await toggle(dock, false);
    check(old !== ext()._bar, 'Shell rebased the later task provider');
    await set('show-focused-window', true);
    check(both(), 'rebased provider still delivers membership changes');
    await set('show-focused-window', false);
    check(neither(), 'rebased task buttons suppress again');
  }
  const panel      = Main.layoutManager.panelBox;
  const wasVisible = panel.visible;
  panel.hide();
  await wait(200);
  check(neither(), 'panel concealment preserves displayed membership');
  panel.visible = wasVisible;
  await set('group-windows', true);
  const targets = ext()._bar.members;
  check(targets.has(a) !== targets.has(b) && count(a) === Number(!targets.has(a)) &&
          count(b) === Number(!targets.has(b)),
        'grouped sibling stays accessible');
  check(faces().every(f => f._windows.every(p => !p._stackAbove ||
                                              f._windows.includes(p._stackAbove))),
        'surviving previews only reference live stacking siblings');
  await set('show-focused-window', true);
  check(both(), 'filtered tasks restore both previews');
  await set('show-focused-window', false);
  await set('group-windows', false);
  await set('show-active-workspace', true);
  b.change_workspace(global.workspace_manager.get_workspace_by_index(1));
  await wait(500);
  check(neither() && !ext()._bar.members.has(b),
        'inactive task has a projected restoration path');
  await set('show-focused-window', true);
  check(both() && cube._targets?.size === 0,
        'live empty snapshot restores inactive and active previews');
  await set('show-focused-window', false);
  const away = b.get_workspace();
  a.change_workspace(away);
  await wait(400);
  await set('group-windows', true);
  check(count(a) + count(b) === 1,
        'inactive group keeps the nonrepresentative accessible');
  away.activate(global.get_current_time());
  await wait(800);
  check([a, b].every(w => count(w) === Number(!ext()._bar.members.has(w))),
        'actual grouped buttons agree on arrival');
  await set('group-windows', false);
  a.stick();
  home.activate(global.get_current_time());
  await wait(800);
  check(a.is_on_all_workspaces() && neither() && ext()._bar.members.has(a),
        'minimized pinned target stays suppressed across switches');
  a.unstick();
  a.change_workspace(home);
  await wait(400);
  if (Main.layoutManager.monitors.length > 1) {
    await set('show-panel-monitor-only', true);
    b.move_to_monitor(1);
    await wait(450);
    check(count(b) === 1, 'monitor exclusion restores inactive preview');
    await set('show-panel-monitor-only', false);
    check(neither(),
          'monitor preference updates projection without changing active buttons');
    b.move_to_monitor(0);
    await wait(400);
  }
  const manager = global.workspace_manager;
  const extra   = manager.append_new_workspace(false, global.get_current_time());
  b.change_workspace(extra);
  for (const space of [extra, home, away, home]) {
    space.activate(global.get_current_time());
    await wait(75);
  }
  b.change_workspace(away);
  manager.remove_workspace(extra, global.get_current_time());
  await wait(900);
  check(neither() && ext()._bar.members.has(a) && !ext()._bar.members.has(b),
        'workspace creation, reversal and removal retain live targets');
  // Simulate loss of the subscription during a session transition.
  cube._unwatch();
  await set('show-focused-window', true);
  getLoginManager().emit('prepare-for-sleep', false);
  await wait(500);
  check(both(), 'simulated resume replaces a lost subscription');
  await set('show-focused-window', false);
  check(neither(), 'replacement subscription delivers subsequent updates');
  const provider = ext();
  provider.disable();
  await wait(350);
  check(both() && cube._targets === null,
        'destroyed bar fails open without an extension state change');
  provider.enable();
  Main.overview.hide();
  await wait(550);
  Main.overview.show();
  await wait(800);
  check(neither(), 'Overview entry discovers replacement bar');
  await set('show-active-workspace', false);
  check(neither(), 'cross-workspace tasks remove both slots');
  a.unminimize();
  await wait(450);
  check(count(a) === 1 && !count(b), 'unminimize immediately restores preview');
  a.minimize();
  await wait(350);
  await toggle(tasks, false);
  check(both(), 'disabling task provider restores native layout');
  await toggle(cubeID, false);
  await toggle(tasks, true);
  await toggle(cubeID, true);
  check(neither(), 'provider-first enable observes existing tasks');
  await toggle(cubeID, false);
  check(both(), 'disabling cube restores both minimized windows');
  await toggle(cubeID, true);
  const policy = Main.extensionManager.lookup(cubeID).stateObj._sticky;
  b.delete(global.get_current_time());
  await wait(550);
  check(!policy._targets.has(b) && !policy._affected.has(b) && !policy._windows.has(b),
        'close discards the suppressed target');
  ext()._bar.tasks.get(a).activate(Clutter.BUTTON_PRIMARY);
  await wait(800);
  check(!a.minimized && !Main.overview.visibleTarget,
        'task activation restores the remaining window');
  await toggle(cubeID, false);
  Main.overview.hide();
  await wait(400);
  await toggle(tasks, false);
}
