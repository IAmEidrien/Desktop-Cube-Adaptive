// SPDX-FileCopyrightText: Eidrien
// SPDX-License-Identifier: GPL-3.0-or-later
import Gtk from 'gi://Gtk?version=4.0';
const app = new Gtk.Application({application_id: ARGV[0]});
app.connect('activate', () => {
  for (let i = 0; i < Number(ARGV[1] ?? 1); i++) {
    const win = new Gtk.ApplicationWindow({
      application: app,
      title: i ? `${ARGV[0]}-${i}` : ARGV[0],
      default_width: 400,
      default_height: 280,
    });
    win.present();
  }
});
app.run([]);
