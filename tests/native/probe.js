// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const wait = ms => new Promise(r => GLib.timeout_add(0, ms, () => {
  r();
  return GLib.SOURCE_REMOVE;
}));
const root = GLib.getenv('REVIEW_ROOT'), uuid = 'desktop-cube-adaptive@eidrien.local';
export default class Probe extends Extension {
  enable() {
    this.id = GLib.timeout_add(0, 3500, () => {
      this.id = 0;
      this.run().catch(e => this.save({error: String(e), stack: e.stack}));
      return GLib.SOURCE_REMOVE;
    });
  }
  disable() {
    if (this.id) GLib.source_remove(this.id);
  }
  save(data) {
    GLib.file_set_contents(`${root}/result.json`,
                           JSON.stringify({checks: this.checks, ...data}, null, 2));
  }
  async run() {
    this.checks = [];
    const check = (ok, label) => {
      if (!ok) throw Error(label);
      this.checks.push(label);
      GLib.file_set_contents(`${root}/progress.json`, JSON.stringify(this.checks));
    };
    Main.overview.hide();
    await wait(500);
    if (GLib.getenv('TEST_VSHELL')) {
      Main.extensionManager.enableExtension('vertical-workspaces@G-dH.github.com');
      await wait(1200);
      check(
        Main.extensionManager.lookup('vertical-workspaces@G-dH.github.com').state === 1,
        'V-Shell enabled');
    }
    if (GLib.getenv('TEST_DOCK')) {
      Main.extensionManager.enableExtension('dash-to-dock-adaptive@eidrien.local');
      await wait(1000);
      check(
        Main.extensionManager.lookup('dash-to-dock-adaptive@eidrien.local').state === 1,
        'D2D-A enabled');
    }
    Main.extensionManager.enableExtension(uuid);
    await wait(1200);
    const info = Main.extensionManager.lookup(uuid);
    check(info.state === 1, `Cube enabled (${info.state}: ${info.error})`);
    const cube = info.stateObj, spatial = cube._spatial, settings = cube._settings;
    check(!settings.get_boolean('spatial-overview'), 'spatial mode defaults off');
    settings.set_boolean('spatial-overview', true);
    settings.set_boolean('spatial-auto-edge', false);
    settings.set_uint('spatial-edge-delay-ms', 50);
    const client =
      Gio.Subprocess.new(['gjs', '-m', `${root}/client.js`, 'org.eidrien.CubeTest'], 0);
    let window;
    for (let i = 0; i < 40 && !window; i++) {
      await wait(100);
      window = global.get_window_actors()
                 .map(a => a.meta_window)
                 .find(w => w.get_title()?.includes('CubeTest'));
    }
    check(!!window, 'real application window exists');
    const pointer =
      (Clutter.get_default_backend?.() ?? global.stage.get_context().get_backend())
        .get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    const move = (x, y) =>
      pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
    move(500, 400);
    await wait(200);
    move(500, 400);
    await wait(200);
    Main.overview.hide();
    await wait(500);
    Main.overview.show();
    await wait(1100);
    const display = Main.overview._overview.controls._workspacesDisplay;
    const views = () => display._workspacesViews;
    const workspaces = () => views().find(v => v._workspaces?.length)?._workspaces;
    check(workspaces().length === 6, 'six existing Cube workspaces');
    let actors        = [...workspaces()];
    const oldFit      = display._fitModeAdjustment.value;
    const workspaceOf = actor => {
      for (let child = actor; child; child = child.get_parent())
        if (workspaces().includes(child)) return child;
      return null;
    };
    const previewOf = actor => {
      for (let child = actor; child; child = child.get_parent())
        if (child.metaWindow === window) return child;
      return null;
    };
    const pickFaces = () => {
      const monitor = Main.layoutManager.primaryMonitor;
      let blank     = 0;
      let previews  = 0;
      let blocked   = 0;
      for (let y = monitor.y + 16; y < monitor.y + monitor.height - 16; y += 24) {
        for (let x = monitor.x + 16; x < monitor.x + monitor.width - 16; x += 24) {
          const all  = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, x, y);
          const hit  = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
          const face = workspaceOf(all);
          if (previewOf(hit)) previews++;
          if (face?._background.opacity !== 0 || previewOf(hit)) continue;
          blank++;
          if (workspaceOf(hit)?._background.opacity === 0) blocked++;
        }
      }
      return {blank, previews, blocked};
    };
    const activeOpacity   = settings.get_int('active-workpace-opacity');
    const inactiveOpacity = settings.get_int('inactive-workpace-opacity');
    for (const hideWallpaper of [true, false]) {
      settings.set_boolean('hide-wallpaper', hideWallpaper);
      settings.set_int('active-workpace-opacity', hideWallpaper ? 255 : 0);
      settings.set_int('inactive-workpace-opacity', hideWallpaper ? 255 : 0);
      await wait(250);
      const picks = pickFaces();
      check(picks.blank > 0 && picks.blocked === 0,
            'transparent workspace backgrounds pass ordinary pointer picks through');
      check(picks.previews > 0, 'visible window preview retains pointer picks');
    }
    settings.set_boolean('hide-wallpaper', true);
    const frameSeries      = {};
    const sampleTransition = async (label, start, done, wallpaperHidden = true) => {
      const frames    = [];
      const startTime = GLib.get_monotonic_time();
      const id        = global.stage.connect('after-update', () => {
        frames.push({
          elapsed: (GLib.get_monotonic_time() - startTime) / 1000,
          progress: spatial.progress,
          fit: display._fitModeAdjustment.value,
          faces: workspaces().map(
            w => ({
              index: w.metaWorkspace.index(),
              visible: w.visible,
              angle: w.rotation_angle_y,
              depth: w.translation_z,
              wallpaper: w._background.opacity,
              surface: spatial._faces.get(w)?.surface?.opacity ?? 0,
              box: [...w.get_transformed_position(), ...w.get_transformed_size()],
            })),
               });
             });
      try {
        start();
        for (let count = 0; count < 100 && !done(); count++) await wait(20);
        await wait(60);
      } finally {
        global.stage.disconnect(id);
      }
      frameSeries[label] = frames;
      GLib.file_set_contents(`${root}/spatial-frames.json`, JSON.stringify(frameSeries));
      check(done(), `${label} settles`);
      const interior = frames.filter(frame => frame.progress > 0 && frame.progress < 1);
      check(new Set(interior.map(frame => frame.progress)).size >= 2,
            `${label} renders multiple distinct intermediate frames`);
      const direction = label.includes('unfold') ? 1 : -1;
      check(
        frames.every((frame, i) => !i ||
                       direction * (frame.progress - frames[i - 1].progress) >= -0.001),
        `${label} progress is monotonic`);
      check(
        interior.every(frame => frame.faces.filter(face => face.visible)
                                  .every(face => face.box.every(Number.isFinite) &&
                                           (!wallpaperHidden || face.wallpaper === 0))),
        `${label} frames have finite geometry and preserve wallpaper visibility`);
      return interior.at(-1).elapsed;
    };
    const shellSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const previousAnimations = shellSettings.get_boolean('enable-animations');
    const previousForce      = global.force_animations;
    const peer = Main.extensionManager.lookup('vertical-workspaces@G-dH.github.com');
    const peerSettings  = peer?.state === 1 ? peer.stateObj.getSettings() : null;
    const previousSpeed = peerSettings?.get_int('animation-speed-factor');
    const unfold = () => {
      spatial.begin(window);
      spatial.show(Main.layoutManager.primaryIndex);
    };
    global.force_animations = true;
    shellSettings.set_boolean('enable-animations', true);
    try {
      const times = [];
      for (const speed of peerSettings ? [100, 175] : [100]) {
        peerSettings?.set_int('animation-speed-factor', speed);
        await wait(650);
        times.push(await sampleTransition(`unfold-${speed}`, unfold,
                                          () => spatial.progress === 1));
        await sampleTransition(`fold-${speed}`, () => spatial.end(),
                               () => !spatial.active);
      }
      if (peerSettings)
        check(times[1] > times[0], 'V-Shell animation speed changes transition timing');

      global.force_animations = false;
      shellSettings.set_boolean('enable-animations', false);
      await wait(100);
      unfold();
      check(spatial.progress === 1, 'reduced motion unfolds immediately');
      spatial.end();
      await wait(80);
      check(!spatial.active && spatial.progress === 0,
            'reduced motion folds immediately');
    } finally {
      spatial.reset();
      shellSettings.set_boolean('enable-animations', previousAnimations);
      global.force_animations = previousForce;
      if (peerSettings) peerSettings.set_int('animation-speed-factor', previousSpeed);
      await wait(650);
    }

    actors            = [...workspaces()];
    const waitForFold = async () => {
      for (let count = 0; count < 100 && spatial.active; count++) await wait(25);
    };
    for (const side of ['top', 'right', 'bottom', 'left']) {
      settings.set_string('spatial-edge', side);
      spatial.begin(window);
      const m = Main.layoutManager.primaryMonitor;
      const x = side === 'left' ? m.x + 1 :
        side === 'right'        ? m.x + m.width - 2 :
                                  m.x + m.width / 2;
      const y = side === 'top' ? m.y + 1 :
        side === 'bottom'      ? m.y + m.height - 2 :
                                 m.y + m.height / 2;
      spatial.motion(x, y);
      await wait(350);
      check(spatial.active, `${side} edge activates`);
      check(workspaces().every((w, i) => w === actors[i]),
            `${side} reuses existing workspace actors`);
      check(workspaces().every(w => w.visible && Math.abs(w.rotation_angle_y) < 0.01),
            `${side} workspaces flat and visible`);
      check(workspaces().every(w => {
        const surface = spatial._faces.get(w)?.surface;
        return w._background.opacity === 0 && surface?.mapped && !surface.reactive;
      }),
            `${side} hidden wallpaper yields decorative drop surfaces`);
      const boxes = workspaces().map(
        w => [...w.get_transformed_position(), ...w.get_transformed_size()]);
      check(boxes.every(b => b.every(Number.isFinite) && b[2] > 0 && b[3] > 0),
            `${side} valid target geometry`);
      const target = workspaces()[4];
      check(target.handleDragOver({metaWindow: window}) !== undefined,
            'native drag target remains available');
      spatial.end();
      await waitForFold();
      check(!spatial.active && display._fitModeAdjustment.value === oldFit,
            `${side} cancellation restores layout`);
      check([...spatial._faces.values()].every(face => !face.surface),
            `${side} cancellation removes decorative surfaces`);
    }
    settings.set_boolean('hide-wallpaper', false);
    settings.set_int('active-workpace-opacity', activeOpacity);
    settings.set_int('inactive-workpace-opacity', inactiveOpacity);
    spatial.begin(window);
    spatial.show(0);
    await wait(300);
    const target = workspaces()[4];
    const accepted =
      target.acceptDrop({metaWindow: window}, null, 0, 0, global.get_current_time());
    check(accepted && window.get_workspace().index() === 4,
          'native drop moves window across four workspaces');
    spatial.end();
    await waitForFold();
    if (Number(GLib.getenv('TEST_MONITORS')) > 1) {
      const secondary = views().find(v => v._workspacesView)?._workspacesView;
      check(!!secondary, 'secondary workspace view exists');
      const fit = secondary._fitModeAdjustment, upper = fit.upper, value = fit.value;
      spatial.begin(window);
      spatial.show(1);
      await wait(400);
      check(fit.value === 1 &&
              secondary._workspaces.every(
                w => [...w.get_transformed_position(), ...w.get_transformed_size()].every(
                  Number.isFinite)),
            'secondary native targets spread with valid geometry');
      check(secondary._workspaces[3].acceptDrop({metaWindow: window}, null, 0, 0,
                                                global.get_current_time()) &&
              window.get_monitor() === 1 && window.get_workspace().index() === 3,
            'native secondary drop changes monitor and workspace');
      spatial.end();
      await waitForFold();
      check(fit.upper === upper && fit.value === value, 'secondary fit bounds restored');
      window.move_to_monitor(0);
      await wait(200);
    }
    Main.overview.hide();
    await wait(400);
    Main.overview.showApps();
    await wait(700);
    spatial.begin(window);
    check(!spatial.dragging, 'app-grid rejects spatial drag');
    Main.overview.hide();
    await wait(400);
    Main.overview.show();
    await wait(600);
    const checkDockSides = async () => {
      if (GLib.getenv('TEST_DOCK')) {
        settings.set_boolean('spatial-auto-edge', true);
        const dockInfo =
          Main.extensionManager.lookup('dash-to-dock-adaptive@eidrien.local');
        const dm =
          (await import(Gio.File.new_for_path(`${dockInfo.path}/extension.js`).get_uri()))
            .dockManager;
        check(!!dm, 'dock manager available');
        for (const [position, expected] of [[0, 'bottom'], [1, 'left'], [2, 'top'],
                                            [3, 'right']]) {
          dm.settings.set_enum('dock-position', position);
          await wait(500);
          check(spatial.edge(0) === expected,
                `dock side ${position} selects ${expected}`);
        }
      }
    };
    if (GLib.getenv('TEST_VSHELL')) {
      const vs = Main.extensionManager.lookup('vertical-workspaces@G-dH.github.com')
                   .stateObj.getSettings();
      check([4, 9].includes(vs.get_int('ws-thumbnails-position')),
            'V-Shell thumbnails remain disabled');
    }
    // Exercise the real pointer/DND path, not only direct signal/method calls.
    settings.set_boolean('spatial-auto-edge', false);
    settings.set_string('spatial-edge', 'top');
    global.workspace_manager.get_workspace_by_index(0).activate(
      global.get_current_time());
    window.change_workspace(global.workspace_manager.get_workspace_by_index(0));
    await wait(800);
    const source        = workspaces()[0]._windows.find(w => w.metaWindow === window);
    const [sx, sy]      = source.get_transformed_position(),
               [sw, sh] = source.get_transformed_size();
    move(sx + sw / 2, sy + sh / 2);
    await wait(150);
    move(sx + sw / 2, sy + sh / 2);
    await wait(150);
    pointer.notify_button(GLib.get_monotonic_time(), 1, Clutter.ButtonState.PRESSED);
    await wait(100);
    move(sx + sw / 2 + 55, sy + sh / 2 + 35);
    await wait(350);
    check(spatial.dragging, 'real pointer drag begins spatial tracking');
    move(Main.layoutManager.primaryMonitor.width / 2, 1);
    await wait(400);
    check(spatial.active, 'real pointer reaches activation edge');
    const destination   = workspaces()[4];
    const [tx, ty]      = destination.get_transformed_position(),
               [tw, th] = destination.get_transformed_size();
    move(tx + tw / 2, ty + th / 2);
    await wait(150);
    pointer.notify_button(GLib.get_monotonic_time(), 1, Clutter.ButtonState.RELEASED);
    await wait(900);
    check(window.get_workspace().index() === 4,
          'real pointer drop reaches distant workspace');
    check(!spatial.active && !spatial.dragging, 'real pointer drop restores Cube');
    spatial.begin(window);
    spatial.show(0);
    await wait(300);
    const beforeDynamic = global.workspace_manager.n_workspaces;
    new Gio.Settings({schema_id: 'org.gnome.mutter'})
      .set_boolean('dynamic-workspaces', true);
    await wait(400);
    check(global.workspace_manager.n_workspaces === beforeDynamic,
          'dynamic workspace collection pauses during drag');
    check(workspaces()[5].acceptDrop({metaWindow: window}, null, 0, 0,
                                     global.get_current_time()),
          'dynamic native distant drop accepts window');
    spatial.end();
    await wait(700);
    check(!spatial.active && window.get_workspace() !== null,
          'dynamic workspace collection resumes safely');
    new Gio.Settings({schema_id: 'org.gnome.mutter'})
      .set_boolean('dynamic-workspaces', false);
    await checkDockSides();
    spatial.begin(window);
    spatial.show(0);
    await wait(250);
    Main.extensionManager.disableExtension(uuid);
    await wait(200);
    check(
      !spatial.active && !spatial.dragging && !spatial._edgeTimer && !spatial._finishIdle,
      'disable clears spatial state');
    check(display._fitModeAdjustment.value === oldFit, 'disable restores fit adjustment');
    Main.extensionManager.enableExtension(uuid);
    await wait(500);
    check(info.state === 1, 're-enable succeeds');
    Main.extensionManager.disableExtension(uuid);
    client.force_exit();
    this.save({pass: true, shell: Config.PACKAGE_VERSION});
  }
}
