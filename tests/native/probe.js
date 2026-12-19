// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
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
    if (GLib.getenv('TEST_SCALE'))
      check(St.ThemeContext.get_for_stage(global.stage).scale_factor === 2,
            'Shell is running at 200% scale');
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
      let duration;
      try {
        start();
        duration = spatial._spread?.get_transition('value')?.duration;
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
      // Software rendering can delay a sampled frame by more than the
      // difference between speed settings. Compare Shell's actual timeline.
      return duration ?? interior.at(-1).elapsed;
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
    const monitor  = Main.layoutManager.primaryMonitor;
    const controls = Main.overview._overview.controls;
    const press    = () =>
      pointer.notify_button(GLib.get_monotonic_time(), 1, Clutter.ButtonState.PRESSED);
    const release = () =>
      pointer.notify_button(GLib.get_monotonic_time(), 1, Clutter.ButtonState.RELEASED);
    settings.set_boolean('enable-overview-dragging', true);
    settings.set_boolean('hide-wallpaper', true);
    await wait(250);
    let emptyPoint;
    const surfaces = new Set([display, controls, Main.overview._overview, ...views()]);
    for (let y = monitor.y + 80; !emptyPoint && y < monitor.y + monitor.height - 80;
         y += 24) {
      for (let x = monitor.x + 80; x < monitor.x + monitor.width - 80; x += 24) {
        const raw = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, x, y);
        const hit = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        if (workspaceOf(raw)?._background.opacity === 0 && surfaces.has(hit)) {
          emptyPoint = [x, y];
          break;
        }
      }
    }
    check(!!emptyPoint, 'transparent face falls through to the Overview surface');
    move(...emptyPoint);
    await wait(150);
    press();
    await wait(100);
    move(emptyPoint[0] - 60, emptyPoint[1]);
    await wait(150);
    check(cube._overviewDragGesture.gesture._state === 2,
          'real pointer starts carousel drag over wallpaper-free backdrop');
    release();
    await wait(600);
    settings.set_boolean('hide-wallpaper', false);
    global.workspace_manager.get_workspace_by_index(0).activate(
      global.get_current_time());
    await wait(600);

    const geometry        = [];
    const beginNativeDrag = async () => {
      const face            = workspaces()[window.get_workspace().index()];
      const preview         = face._windows.find(w => w.metaWindow === window);
      const parent          = preview.get_parent();
      const [x, y]          = preview.get_transformed_position();
      const [width, height] = preview.get_transformed_size();
      move(x + width * 0.4, y + height / 2);
      await wait(150);
      move(x + width * 0.4, y + height / 2);
      await wait(150);
      const hit = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE,
                                                ...global.get_pointer().slice(0, 2));
      GLib.file_set_contents(`${root}/pointer-state.json`, JSON.stringify({
        x,
        y,
        width,
        height,
        pointer: global.get_pointer(),
        hit: String(hit),
        parent: String(hit?.get_parent()),
        preview: String(preview),
      }));
      check(preview.contains(hit), 'off-center pointer reaches the intended window');
      press();
      await wait(100);
      // Move across the drag threshold inside the preview, even on small tiles.
      move(x + width * 0.4 + 25, y + height / 2);
      await wait(80);
      move(x + width * 0.4 + 65, y + height / 2 + 45);
      for (let i = 0; i < 40 && !spatial.dragging; i++) await wait(40);
      await wait(150);
      check(spatial.dragging, 'real pointer drag begins spatial tracking');
      const drag = preview._draggable;
      const size = drag._dragActor.get_transformed_size();
      geometry.push(
        {width, height, size, offset: [drag._dragOffsetX, drag._dragOffsetY]});
      GLib.file_set_contents(`${root}/geometry.json`, JSON.stringify(geometry));
      check(Math.abs(size[0] - width) < 3 && Math.abs(size[1] - height) < 3,
            'native drag retains projected size');
      check(Math.abs(drag._dragStartX + drag._dragOffsetX - x) < 3 &&
              Math.abs(drag._dragStartY + drag._dragOffsetY - y) < 3,
            'off-center grab retains its pointer offset');
      move(monitor.x + monitor.width / 2, monitor.y + 1);
      for (let i = 0; i < 60 && spatial.progress !== 1; i++) await wait(40);
      await wait(150);
      check(spatial.progress === 1, 'real pointer reaches activation edge');
      const boxes = workspaces().map(
        w => [...w.get_transformed_position(), ...w.get_transformed_size()]);
      geometry.push({boxes});
      GLib.file_set_contents(`${root}/geometry.json`, JSON.stringify(geometry));
      check(
        boxes.every(([bx, by, bw, bh]) => bw > monitor.width / 8 &&
                      bh > monitor.height / 10 && bx >= monitor.x - 1 &&
                      by >= monitor.y - 1 && bx + bw <= monitor.x + monitor.width + 1 &&
                      by + bh <= monitor.y + monitor.height + 1),
        'usable on-screen drop targets');
      check(preview.get_parent() === parent && preview.opacity === 0 &&
              preview._draggable._dragActor !== preview,
            'spatial drag leaves its source in the workspace layout');
      return preview;
    };

    const original = workspaces()[0]._windows.find(p => p.metaWindow === window);
    const savedMax = original._draggable._dragActorMaxSize;

    const source               = await beginNativeDrag();
    const [restoreX, restoreY] = source._draggable._getRestoreLocation();
    const [sourceX, sourceY]   = source.get_transformed_position();
    check(Math.abs(restoreX - sourceX) < 1 && Math.abs(restoreY - sourceY) < 1,
          'native snapback targets the currently allocated preview');
    const keyboard =
      (Clutter.get_default_backend?.() ?? global.stage.get_context().get_backend())
        .get_default_seat()
        .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    keyboard.notify_key(GLib.get_monotonic_time(), 1, Clutter.KeyState.PRESSED);
    keyboard.notify_key(GLib.get_monotonic_time(), 1, Clutter.KeyState.RELEASED);
    release();
    await wait(900);
    check(!spatial._dragPreview && source._draggable._dragActorMaxSize === savedMax,
          'snapback releases the drag clone and restores native sizing');
    check(!spatial.active && !source.inDrag && source.opacity > 0 &&
            source.get_parent() === workspaces()[0]._container &&
            window.get_workspace().index() === 0,
          'cancelling restores the original preview without moving the window');

    settings.set_boolean('hide-wallpaper', true);
    Main.overview.hide();
    await wait(600);
    const crowded = 'org.eidrien.CubeCrowd';
    const crowd =
      Gio.Subprocess.new(['gjs', '-m', `${root}/client.js`, crowded, '12'], 0);
    for (let i = 0; i < 60 && global.get_window_actors().length < 13; i++)
      await wait(100);
    Main.overview.show();
    await wait(1000);
    for (let i = 0; i < 60 && workspaces()[0]._windows.length < 13; i++) await wait(100);
    await wait(800);
    check(workspaces()[0]._windows.length >= 13, 'crowded workspace populated');
    await beginNativeDrag();
    check(geometry[3].boxes.every((box, i) =>
                                    Math.abs(box[2] - geometry[1].boxes[i][2]) < 3 &&
                                    Math.abs(box[3] - geometry[1].boxes[i][3]) < 3),
          'window count does not reduce drop surfaces');
    const dropOn = async destination => {
      const [tx, ty] = destination.get_transformed_position();
      const [tw, th] = destination.get_transformed_size();
      move(tx + tw / 2, ty + th / 2);
      await wait(150);
      release();
      await wait(900);
    };
    await dropOn(workspaces()[4]);
    check(window.get_workspace().index() === 4,
          'real pointer drop reaches distant workspace');
    check(!spatial.active && !spatial.dragging, 'real pointer drop restores Cube');
    window.get_workspace().activate(global.get_current_time());
    await wait(1000);
    check(Math.abs(workspaces()[4].rotation_angle_y) < 0.01,
          'destination faces the pointer after the drop and switch');
    await beginNativeDrag();
    await dropOn(workspaces()[0]);
    check(window.get_workspace().index() === 0 && !spatial.active,
          'real return drop reaches the occupied workspace');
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
    check(!cube._disconnectScroll, 'disable removes scroll reconciliation');
    check(display._fitModeAdjustment.value === oldFit, 'disable restores fit adjustment');
    Main.extensionManager.enableExtension(uuid);
    await wait(500);
    check(info.state === 1, 're-enable succeeds');
    Main.extensionManager.disableExtension(uuid);
    crowd.force_exit();
    client.force_exit();
    this.save({pass: true, shell: Config.PACKAGE_VERSION});
  }
}
