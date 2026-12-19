// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: MIT
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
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
  await toggle(tasks, true);
  const ext = () => Main.extensionManager.lookup(tasks).stateObj;
  const set = async (key, value) => {
    ext().settings.set_boolean(key, value);
    await wait(350);
  };
  await set('group-windows', false);
  check(neither() && a.minimized && b.minimized && home.list_windows().includes(a),
        'only presentation changes when both tasks are available');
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
  check(!count(a) && count(b) === 1, 'workspace filter restores moved preview');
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
  Main.overview.hide();
  await wait(400);
  await toggle(tasks, false);
}
