# RiftTransfer

Move photos, videos and documents between your phone and your PC over your own Wi-Fi or phone hotspot. No cloud, no mobile data, no cable.

The PC runs RiftTransfer. Phones pair once with a QR code, then send and receive through their browser (or from a home-screen icon).

## What it does

- **Phone to PC**: files land in the `Received` folder next to the app, under their real names, ready for CapCut or anything else.
- **PC to phone**: pick a device and send.
- **Phone to phone**: pick another paired device. The file goes through the PC, so the PC app needs to be running.
- **Resumable uploads**: if the connection drops halfway through a big video, pick the same file again and it carries on where it stopped.
- **You stay in control**: every new device has to be approved on the PC, and each device can be limited to sending only or receiving only.

## Run it

### The easy way (Windows)

1. Install Python from python.org (tick **Add Python to PATH**).
2. Double-click `run.bat`. The first time it sets itself up, then opens the dashboard in your browser.

Or build a single `RiftTransfer.exe`: double-click `build_exe.bat`. The app appears in `dist\RiftTransfer.exe`. Keep it in its own folder, because your received files and pairings are saved next to it.

### From a terminal

```bash
python -m venv .venv
.venv\Scripts\activate        # Windows (macOS/Linux: source .venv/bin/activate)
pip install -r requirements.txt
python main.py
```

The dashboard opens at `http://127.0.0.1:8765`. If port 8765 is busy, set `RIFT_PORT` to another number first.

## Pair a phone

1. On the PC dashboard a QR code is already waiting (it renews itself).
2. Scan it with the phone camera, name the phone, and approve it on the PC under **Devices**.
3. Pairing the same phone again? The PC offers **Approve & replace old**, so you do not end up with duplicates.

Can't scan? Open the PC's address (shown on the dashboard) in the phone browser and type the pairing code.

## Privacy: who can see whom

- A newly paired phone can only send to the **PC**. It cannot see or send to any other phone.
- To let two phones exchange files, open **Devices** on the PC and tick the other device under the phone's name. Untick to disconnect them.
- Revoking a device removes it from everyone's send list straight away and blocks any further sending to it.
- Files already sent stay where they are after two devices are disconnected.
- The PC owner can always see everything. That is by design.

## Installable apps (built in the cloud by GitHub)

Push this folder to your GitHub repo. Then open the **Actions** tab, choose **Build apps**, and wait for it to turn green. At the bottom of the run, under **Artifacts**, download:

- `RiftTransfer-windows`: contains `RiftTransfer.exe` (double-click to run; no Python needed).
- `RiftTransfer-android`: contains `app-debug.apk`. Copy it to the phone and open it. Android will ask you to allow installs from that source. Play Protect may warn about an unknown app, because it is not from the Play Store.

The Android app asks for the PC's address once (for example `172.20.10.2:8765`) and remembers it. Use **Change PC address** at the bottom of the page to switch PCs.

Windows may show a SmartScreen warning for the unsigned exe: choose **More info**, then **Run anyway**. Microsoft Store and Play Store listings are not set up yet.

## Use it like an app

- **iPhone (Safari):** Share, then **Add to Home Screen**. The home-screen app keeps its own pairing, so pair once more inside it with the code.
- **Android (Chrome):** menu, then **Add to Home screen** or **Install app**.

Because the PC is on your local network (plain `http://`), Chrome may add it as a shortcut that still shows a thin address bar. Proper installable-app mode needs HTTPS or a native app.

## Good to know

- Both devices must be on the same network. A phone hotspot works, and uses no data for transfers between devices on it.
- The first time you run it, Windows asks about the firewall. Allow it on **Private networks**.
- If the PC's address changes (new hotspot or router), open the new address and re-add the home-screen icon.
- Use it on trusted networks only. It is not designed to be exposed to the internet.
- Keep `.rift_admin_secret`, `rifttransfer.db` and `Received/` private. They are listed in `.gitignore` so they are not committed.

## Built with

Python, FastAPI, and plain HTML, CSS and JavaScript.

## Roadmap

- Device discovery without the PC in the middle
- A native Android app (phone to phone directly)
- Folder transfers
