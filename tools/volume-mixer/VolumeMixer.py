# -*- coding: utf-8 -*-
"""
Микшер громкости для Windows.

Что умеет:
  * общая громкость и «без звука» для устройства вывода;
  * громкость и «без звука» отдельно для каждого приложения;
  * переключение устройства вывода (колонки / наушники / HDMI);
  * автообновление списка приложений (раз в ~1.2 сек).

Запускать через RUN.bat: он сам поставит нужную библиотеку pycaw.
"""

import sys

try:
    import tkinter as tk
    from tkinter import ttk, messagebox
except Exception:
    print("Нет tkinter. Поставь Python с python.org (галочка Add python.exe to PATH).")
    sys.exit(1)

try:
    from pycaw.pycaw import AudioUtilities
    from pycaw.constants import EDataFlow, DEVICE_STATE, ERole, AudioSessionState
    HAVE_PYCAW = True
except Exception as exc:  # noqa: BLE001
    HAVE_PYCAW = False
    PYCAW_ERROR = exc

BG = "#1b1b1f"
FG = "#e9e9ee"
ROW = "#26262b"
DIM = "#9b9ba6"
ACC = "#ffb43c"
MUTE_ON = "#c0392b"


def _short_name(name, limit=22):
    name = str(name or "")
    if len(name) > limit:
        name = name[: limit - 1] + "…"
    return name


class MixerApp(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("Микшер громкости")
        self.geometry("500x600")
        self.minsize(420, 340)
        self.configure(bg=BG)
        self.rows = {}          # key -> dict(виджеты + session)
        self.devices = []       # [(id, name), ...]
        self.speakers = None
        self._suppress = False
        self._drag_key = None
        self._build_ui()
        self.reload_devices()
        self.refresh_all()
        self.after(1200, self._tick)

    # ---------- интерфейс ----------

    def _build_ui(self):
        pad = {"padx": 10, "pady": 6}

        top = tk.Frame(self, bg=BG)
        top.pack(fill="x", **pad)

        tk.Label(top, text="Устройство:", bg=BG, fg=DIM).pack(side="left")
        self.dev_combo = ttk.Combobox(top, values=[], state="readonly", width=28)
        self.dev_combo.pack(side="left", padx=6)
        self.dev_combo.bind("<<ComboboxSelected>>", self.on_pick_device)

        tk.Button(top, text="Звук Windows", relief="flat", bd=0, bg=ROW, fg=FG,
                  activebackground="#35353c", activeforeground=FG,
                  command=self.open_windows_sound).pack(side="right")

        master = tk.Frame(self, bg=ROW, padx=10, pady=8)
        master.pack(fill="x", **pad)
        self.master_label = tk.Label(master, text="Общая громкость", bg=ROW, fg=FG,
                                     anchor="w")
        self.master_label.grid(row=0, column=0, sticky="w")
        self.master_scale = tk.Scale(
            master, from_=0, to=100, orient="horizontal", showvalue=0, resolution=1,
            bg=ROW, fg=FG, troughcolor="#3a3a42", highlightthickness=0, bd=0,
            sliderrelief="flat", activebackground=ACC, length=220,
            command=self.on_master_scale,
        )
        self.master_scale.grid(row=0, column=1, sticky="we", padx=8)
        self.master_value = tk.Label(master, text="—", bg=ROW, fg=DIM, width=5,
                                     anchor="e")
        self.master_value.grid(row=0, column=2)
        self.master_mute = tk.Button(master, text="M", width=3, relief="flat", bd=0,
                                     bg=ROW, fg=FG, command=self.toggle_master_mute)
        self.master_mute.grid(row=0, column=3, padx=(8, 0))
        master.columnconfigure(1, weight=1)

        head = tk.Frame(self, bg=BG)
        head.pack(fill="x", padx=10)
        tk.Label(head, text="Приложения", bg=BG, fg=DIM).pack(side="left")
        self.count_label = tk.Label(head, text="", bg=BG, fg=DIM)
        self.count_label.pack(side="right")

        box = tk.Frame(self, bg=BG)
        box.pack(fill="both", expand=True, padx=4, pady=4)
        self.canvas = tk.Canvas(box, bg=BG, highlightthickness=0)
        scroll = ttk.Scrollbar(box, orient="vertical", command=self.canvas.yview)
        self.canvas.configure(yscrollcommand=scroll.set)
        self.canvas.pack(side="left", fill="both", expand=True)
        scroll.pack(side="right", fill="y")
        self.inner = tk.Frame(self.canvas, bg=BG)
        self._win = self.canvas.create_window((0, 0), window=self.inner, anchor="nw")
        self.inner.bind("<Configure>", lambda e: self.canvas.configure(
            scrollregion=self.canvas.bbox("all")))
        self.canvas.bind("<Configure>", lambda e: self.canvas.itemconfigure(
            self._win, width=e.width))
        self.canvas.bind_all("<MouseWheel>", self._on_wheel)

        bottom = tk.Frame(self, bg=BG)
        bottom.pack(fill="x", padx=10, pady=(0, 8))
        self.auto_var = tk.BooleanVar(value=True)
        tk.Checkbutton(bottom, text="Обновлять автоматически", variable=self.auto_var,
                       bg=BG, fg=DIM, selectcolor=ROW, activebackground=BG,
                       activeforeground=FG, highlightthickness=0).pack(side="left")
        tk.Button(bottom, text="Обновить", relief="flat", bd=0, bg=ROW, fg=FG,
                  activebackground="#35353c", activeforeground=FG,
                  command=self.refresh_all).pack(side="right")

    def _on_wheel(self, event):
        try:
            self.canvas.yview_scroll(int(-event.delta / 120), "units")
        except Exception:
            pass

    def open_windows_sound(self):
        try:
            import os
            os.startfile("ms-settings:sound")
        except Exception:
            pass

    # ---------- устройства и общая громкость ----------

    def reload_devices(self):
        names = []
        self.devices = []
        try:
            for dev in AudioUtilities.GetAllDevices(
                data_flow=EDataFlow.eRender.value,
                device_state=DEVICE_STATE.ACTIVE.value,
            ):
                name = dev.FriendlyName or "Устройство"
                self.devices.append((dev.id, name))
                names.append(name)
        except Exception as exc:  # noqa: BLE001
            self.count_label.config(text="нет звуковых устройств")
            print("devices:", exc)
        self.dev_combo["values"] = names
        try:
            cur = AudioUtilities.GetSpeakers()
            self.speakers = cur
            cur_name = cur.FriendlyName if cur else ""
            if cur_name in names:
                self.dev_combo.current(names.index(cur_name))
            elif names:
                self.dev_combo.current(0)
        except Exception as exc:  # noqa: BLE001
            self.speakers = None
            print("speakers:", exc)

    def on_pick_device(self, _event=None):
        idx = self.dev_combo.current()
        if idx < 0 or idx >= len(self.devices):
            return
        dev_id, name = self.devices[idx]
        try:
            AudioUtilities.SetDefaultDevice(
                dev_id,
                roles=[ERole.eConsole, ERole.eMultimedia, ERole.eCommunications],
            )
        except Exception as exc:  # noqa: BLE001
            messagebox.showerror("Не получилось переключить устройство", str(exc))
            return
        self.after(400, self._after_device_change)

    def _after_device_change(self):
        self.reload_devices()
        self.clear_rows()
        self.refresh_all()

    def refresh_master(self):
        try:
            if self.speakers is None:
                self.speakers = AudioUtilities.GetSpeakers()
            vol = int(round(self.speakers.volume_percent))
            muted = bool(self.speakers.EndpointVolume.GetMute())
        except Exception:
            self.master_value.config(text="—")
            self.master_scale.config(state="disabled")
            return
        self.master_scale.config(state="normal")
        self._suppress = True
        self.master_scale.set(vol)
        self._suppress = False
        self.master_value.config(text="%d%%" % vol)
        self.master_label.config(text="Общая громкость" + ("  (без звука)" if muted else ""))
        self.master_mute.config(bg=MUTE_ON if muted else ROW)

    def on_master_scale(self, value):
        if self._suppress or self.speakers is None:
            return
        try:
            self.speakers.volume_percent = float(value)
            self.master_value.config(text="%d%%" % int(float(value)))
        except Exception:
            pass

    def toggle_master_mute(self):
        try:
            if self.speakers is None:
                self.speakers = AudioUtilities.GetSpeakers()
            muted = bool(self.speakers.EndpointVolume.GetMute())
            self.speakers.EndpointVolume.SetMute(0 if muted else 1, None)
        except Exception:
            pass
        self.after(120, self.refresh_master)

    # ---------- приложения ----------

    def _collect(self):
        items = []
        raw = {}
        for session in AudioUtilities.GetAllSessions():
            try:
                if session.State == AudioSessionState.Expired:
                    continue
                key = session.Identifier
                if not key:
                    key = str(session.ProcessId)
                try:
                    name = session.DisplayName
                except Exception:
                    name = ""
                proc = session.Process
                if not name:
                    name = proc.name() if proc is not None else ""
                if not name:
                    name = "Системные звуки" if session.ProcessId == 0 else \
                        "PID %s" % session.ProcessId
                sv = session.SimpleAudioVolume
                vol = int(round(sv.GetVolume() * 100))
                muted = bool(sv.GetMute())
                raw.setdefault(name, []).append(session.ProcessId)
                items.append({
                    "key": key, "name": name, "pid": session.ProcessId,
                    "vol": vol, "muted": muted, "session": session, "sv": sv,
                })
            except Exception:
                continue
        for it in items:
            if len(raw.get(it["name"], [])) > 1:
                it["name"] = "%s (%s)" % (it["name"], it["pid"])
        return items

    def refresh_sessions(self):
        try:
            items = self._collect()
        except Exception:
            return
        seen = set()
        for it in items:
            key = it["key"]
            seen.add(key)
            row = self.rows.get(key)
            if row is None:
                row = self._make_row(key, it["name"])
                self.rows[key] = row
            row["sv"] = it["sv"]
            row["session"] = it["session"]
            if self._drag_key != key:
                self._suppress = True
                row["scale"].set(it["vol"])
                self._suppress = False
                row["value"].config(text="%d%%" % it["vol"])
            row["mute"].config(bg=MUTE_ON if it["muted"] else ROW)
            row["mute"].config(text="M" if it["muted"] else "m")
        for key in list(self.rows):
            if key not in seen:
                try:
                    self.rows[key]["frame"].destroy()
                except Exception:
                    pass
                del self.rows[key]
        self.count_label.config(text="%d шт." % len(self.rows))

    def _make_row(self, key, name):
        f = tk.Frame(self.inner, bg=ROW, padx=8, pady=6)
        f.pack(fill="x", padx=6, pady=3)
        lbl = tk.Label(f, text=_short_name(name), bg=ROW, fg=FG, anchor="w", width=20)
        lbl.grid(row=0, column=0, sticky="w")
        sc = tk.Scale(
            f, from_=0, to=100, orient="horizontal", showvalue=0, resolution=1,
            bg=ROW, fg=FG, troughcolor="#3a3a42", highlightthickness=0, bd=0,
            sliderrelief="flat", activebackground=ACC, length=180,
            command=lambda v, k=key: self.on_app_scale(k, v),
        )
        sc.grid(row=0, column=1, sticky="we", padx=6)
        sc.bind("<ButtonPress-1>", lambda e, k=key: self._set_drag(k))
        sc.bind("<ButtonRelease-1>", lambda e: self._set_drag(None))
        val = tk.Label(f, text="", bg=ROW, fg=DIM, width=5, anchor="e")
        val.grid(row=0, column=2)
        btn = tk.Button(f, text="m", width=3, relief="flat", bd=0, bg=ROW, fg=FG,
                        activebackground="#35353c",
                        command=lambda k=key: self.toggle_app_mute(k))
        btn.grid(row=0, column=3, padx=(8, 0))
        f.columnconfigure(1, weight=1)
        return {"frame": f, "scale": sc, "value": val, "mute": btn,
                "sv": None, "session": None, "name": name}

    def _set_drag(self, key):
        self._drag_key = key

    def on_app_scale(self, key, value):
        if self._suppress:
            return
        row = self.rows.get(key)
        if not row or row["sv"] is None:
            return
        try:
            row["sv"].SetVolume(float(value) / 100.0, None)
            row["value"].config(text="%d%%" % int(float(value)))
        except Exception:
            pass

    def toggle_app_mute(self, key):
        row = self.rows.get(key)
        if not row or row["sv"] is None:
            return
        try:
            muted = bool(row["sv"].GetMute())
            row["sv"].SetMute(0 if muted else 1, None)
            row["mute"].config(bg=ROW if muted else MUTE_ON,
                               text="m" if muted else "M")
        except Exception:
            pass

    def clear_rows(self):
        for row in self.rows.values():
            try:
                row["frame"].destroy()
            except Exception:
                pass
        self.rows = {}

    # ---------- цикл ----------

    def refresh_all(self):
        self.refresh_master()
        self.refresh_sessions()

    def _tick(self):
        try:
            if self.auto_var.get():
                self.refresh_all()
        except Exception:
            pass
        self.after(1200, self._tick)


def main():
    if not sys.platform.startswith("win"):
        print("Это приложение только для Windows.")
        return
    if not HAVE_PYCAW:
        root = tk.Tk()
        root.withdraw()
        messagebox.showerror(
            "Не хватает библиотеки pycaw",
            "Не установилась библиотека pycaw.\n\n"
            "Закрой это окно и запусти RUN.bat - он поставит её сам.\n\n"
            "Если не помогло, открой командную строку в этой папке и выполни:\n"
            "python -m pip install pycaw\n\n"
            "Ошибка: %s" % PYCAW_ERROR,
        )
        return
    app = MixerApp()
    app.mainloop()


if __name__ == "__main__":
    main()
