from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import mimetypes
import os
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
import webbrowser
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

import qrcode
import uvicorn
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# A windowless launch (pythonw / a --noconsole build) has no stdout or stderr.
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w")


# ---------------------------------------------------------
# Paths and settings
# ---------------------------------------------------------

FROZEN = bool(getattr(sys, "frozen", False))

if FROZEN:
    # Built with PyInstaller (RiftTransfer.exe): your data lives next to the
    # .exe, while the bundled web files are unpacked to a temporary folder.
    BASE = Path(sys.executable).resolve().parent
    WEB = Path(getattr(sys, "_MEIPASS", BASE)) / "web"
else:
    BASE = Path(__file__).resolve().parent
    WEB = BASE / "web"

RECEIVED = BASE / "Received"
PARTIALS = RECEIVED / ".partials"
DB_PATH = BASE / "rifttransfer.db"
ADMIN_SECRET_PATH = BASE / ".rift_admin_secret"

HOST = "0.0.0.0"
PORT = int(os.environ.get("RIFT_PORT", "8765"))
CHUNK_SIZE = 4 * 1024 * 1024
PAIR_CODE_MINUTES = 10
PAIR_REQUEST_MINUTES = 30
PARTIAL_MAX_AGE_HOURS = 48
DOWNLOAD_TICKET_SECONDS = 300

RECEIVED.mkdir(parents=True, exist_ok=True)
PARTIALS.mkdir(parents=True, exist_ok=True)
if not FROZEN:
    WEB.mkdir(parents=True, exist_ok=True)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def sha256(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def get_admin_secret() -> str:
    if ADMIN_SECRET_PATH.exists():
        return ADMIN_SECRET_PATH.read_text(encoding="utf-8").strip()

    secret = secrets.token_urlsafe(48)
    ADMIN_SECRET_PATH.write_text(secret, encoding="utf-8")
    try:
        os.chmod(ADMIN_SECRET_PATH, 0o600)
    except OSError:
        pass
    return secret


ADMIN_SECRET = get_admin_secret()

app = FastAPI(title="RiftTransfer", version="3.0")


# ---------------------------------------------------------
# Database
# ---------------------------------------------------------

@contextmanager
def db():
    conn = sqlite3.connect(DB_PATH, timeout=20)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    with db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                can_upload INTEGER NOT NULL DEFAULT 1,
                can_download INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                last_seen TEXT
            );

            CREATE TABLE IF NOT EXISTS pair_requests (
                id TEXT PRIMARY KEY,
                secret_hash TEXT NOT NULL,
                name TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                device_id TEXT,
                issued_token TEXT,
                created_at TEXT NOT NULL,
                FOREIGN KEY(device_id) REFERENCES devices(id)
                    ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS files (
                id TEXT PRIMARY KEY,
                filename TEXT NOT NULL,
                disk_name TEXT NOT NULL UNIQUE,
                size INTEGER NOT NULL,
                content_type TEXT,
                owner_device_id TEXT,
                target_device_id TEXT,
                created_at TEXT NOT NULL,
                FOREIGN KEY(owner_device_id) REFERENCES devices(id)
                    ON DELETE SET NULL,
                FOREIGN KEY(target_device_id) REFERENCES devices(id)
                    ON DELETE SET NULL
            );

            CREATE INDEX IF NOT EXISTS idx_files_owner
                ON files(owner_device_id);

            CREATE INDEX IF NOT EXISTS idx_files_target
                ON files(target_device_id);
            """
        )

        # Who may send files to whom. Private by default: a device can only
        # reach the PC unless the PC owner connects it to another device.
        links_existed = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'device_links'"
        ).fetchone()

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS device_links (
                device_a TEXT NOT NULL,
                device_b TEXT NOT NULL,
                PRIMARY KEY (device_a, device_b),
                CHECK (device_a < device_b),
                FOREIGN KEY(device_a) REFERENCES devices(id) ON DELETE CASCADE,
                FOREIGN KEY(device_b) REFERENCES devices(id) ON DELETE CASCADE
            )
            """
        )

        if not links_existed:
            # Upgrading from an older version, where every paired device could
            # reach every other one. Keep that for the devices that exist now;
            # devices paired from now on start out private.
            ids = sorted(row["id"] for row in conn.execute("SELECT id FROM devices"))
            for index, first in enumerate(ids):
                for second in ids[index + 1:]:
                    conn.execute(
                        "INSERT OR IGNORE INTO device_links (device_a, device_b) VALUES (?, ?)",
                        (first, second),
                    )


init_db()


# In-memory state. Upload sessions are also written to disk (meta.json), so an
# interrupted upload can be resumed even after the server restarts.
pairing_code: Optional[str] = None
pairing_expires: Optional[datetime] = None
upload_sessions: dict[str, dict] = {}
completed_uploads: dict[str, dict] = {}
download_tickets: dict[str, dict] = {}


def cleanup_old_partials() -> None:
    """Remove abandoned half-finished uploads."""
    cutoff = time.time() - PARTIAL_MAX_AGE_HOURS * 3600
    try:
        for entry in PARTIALS.iterdir():
            try:
                if entry.is_dir() and entry.stat().st_mtime < cutoff:
                    shutil.rmtree(entry, ignore_errors=True)
            except OSError:
                continue
    except OSError:
        pass


cleanup_old_partials()


# ---------------------------------------------------------
# Network and filename helpers
# ---------------------------------------------------------

def local_ip() -> str:
    """Find the LAN address used for QR pairing."""
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("8.8.8.8", 80))
        address = sock.getsockname()[0]
        sock.close()
        return address
    except OSError:
        pass

    try:
        return socket.gethostbyname(socket.gethostname())
    except OSError:
        return "127.0.0.1"


def is_loopback(request: Request) -> bool:
    host = request.client.host if request.client else ""
    return host in {"127.0.0.1", "::1", "localhost", "testclient"}


WINDOWS_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


def clean_filename(name: str) -> str:
    # Keep only the filename, never a supplied directory path.
    name = Path(name.replace("\\", "/")).name
    name = "".join(
        char for char in name
        if char.isprintable() and char not in '<>:"/\\|?*'
    ).strip(" .")

    # Windows refuses names like CON or NUL.
    if name.split(".")[0].upper() in WINDOWS_RESERVED:
        name = "_" + name

    # Very long names break Windows paths; shorten but keep the extension.
    if len(name) > 150:
        path = Path(name)
        suffix = path.suffix[:20]
        name = path.stem[: 150 - len(suffix)] + suffix

    return name or "untitled-file"


def open_unique(filename: str):
    """Create a new file in Received. Adds (1), (2)... if the name is taken."""
    path = Path(filename)
    stem, suffix = path.stem, path.suffix
    candidate, number = filename, 1

    while True:
        try:
            handle = (RECEIVED / candidate).open("xb")
            return candidate, handle
        except FileExistsError:
            candidate = f"{stem} ({number}){suffix}"
            number += 1


# ---------------------------------------------------------
# Authentication helpers
# ---------------------------------------------------------

def require_admin(request: Request) -> None:
    supplied = request.headers.get("X-Rift-Admin", "")
    if not supplied or not secrets.compare_digest(supplied, ADMIN_SECRET):
        raise HTTPException(status_code=401, detail="Admin authorization required")


def get_device(
    device_token: Optional[str],
    *,
    upload: bool = False,
    download: bool = False,
) -> sqlite3.Row:
    if not device_token:
        raise HTTPException(status_code=401, detail="Pair this device first")

    with db() as conn:
        device = conn.execute(
            "SELECT * FROM devices WHERE token_hash = ?",
            (sha256(device_token),),
        ).fetchone()

        if not device:
            raise HTTPException(status_code=401, detail="Device access revoked")

        if upload and not device["can_upload"]:
            raise HTTPException(status_code=403, detail="Sending files is disabled for this device")

        if download and not device["can_download"]:
            raise HTTPException(status_code=403, detail="Receiving files is disabled for this device")

        conn.execute(
            "UPDATE devices SET last_seen = ? WHERE id = ?",
            (utc_now(), device["id"]),
        )

        return device


def authenticate(
    request: Request,
    admin_token: Optional[str],
    device_token: Optional[str],
    *,
    upload: bool = False,
    download: bool = False,
) -> tuple[str, Optional[sqlite3.Row]]:
    """Return ('admin', None) or ('device', device_row)."""
    if admin_token and secrets.compare_digest(admin_token, ADMIN_SECRET):
        return "admin", None

    device = get_device(
        device_token,
        upload=upload,
        download=download,
    )
    return "device", device


def public_device(device: sqlite3.Row) -> dict:
    return {
        "id": device["id"],
        "name": device["name"],
        "can_upload": bool(device["can_upload"]),
        "can_download": bool(device["can_download"]),
        "created_at": device["created_at"],
        "last_seen": device["last_seen"],
    }


def ordered_pair(first: str, second: str) -> tuple[str, str]:
    return (first, second) if first < second else (second, first)


def are_linked(conn: sqlite3.Connection, first: str, second: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM device_links WHERE device_a = ? AND device_b = ?",
        ordered_pair(first, second),
    ).fetchone() is not None


def get_file_for_user(
    file_id: str,
    role: str,
    device: Optional[sqlite3.Row],
) -> sqlite3.Row:
    with db() as conn:
        item = conn.execute(
            "SELECT * FROM files WHERE id = ?",
            (file_id,),
        ).fetchone()

    if not item:
        raise HTTPException(status_code=404, detail="File not found")

    if role == "admin":
        return item

    # A paired device may access only its own uploads or files
    # explicitly shared with it.
    if item["owner_device_id"] == device["id"]:
        return item

    if item["target_device_id"] == device["id"]:
        return item

    raise HTTPException(status_code=403, detail="This file has not been shared with your device")


# ---------------------------------------------------------
# Request models
# ---------------------------------------------------------

class PairRequestBody(BaseModel):
    code: str
    device_name: str = Field(min_length=1, max_length=80)


class ApproveBody(BaseModel):
    # Optional: replace an older entry of the same phone instead of keeping both.
    replace_device_id: Optional[str] = None


class PermissionBody(BaseModel):
    can_upload: bool
    can_download: bool


class ShareBody(BaseModel):
    device_id: str


class LinkBody(BaseModel):
    device_a: str
    device_b: str
    linked: bool


class UploadStartBody(BaseModel):
    filename: str = Field(min_length=1, max_length=500)
    size: int = Field(ge=0)
    target_device_id: Optional[str] = None


class UploadFinishBody(BaseModel):
    upload_id: str


# ---------------------------------------------------------
# Main page and static assets
# ---------------------------------------------------------

NO_CACHE = {"Cache-Control": "no-cache"}


class NoCacheStaticFiles(StaticFiles):
    """Always revalidate, so edited web files show up without a hard refresh."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


@app.get("/", response_class=HTMLResponse)
def home():
    index = WEB / "index.html"
    if not index.exists():
        return HTMLResponse(
            "<h1>RiftTransfer</h1><p>Place your interface in the web folder.</p>",
            status_code=200,
        )
    return HTMLResponse(index.read_text(encoding="utf-8"), headers=NO_CACHE)


@app.get("/manifest.webmanifest")
def web_manifest():
    path = WEB / "manifest.webmanifest"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Manifest not found")
    return FileResponse(
        path,
        media_type="application/manifest+json",
        headers=NO_CACHE,
    )


if WEB.exists():
    app.mount("/web", NoCacheStaticFiles(directory=WEB), name="web")


@app.get("/api/health")
def health():
    return {"ok": True, "app": "RiftTransfer", "version": "3.0"}


@app.get("/api/info")
def info():
    # Deliberately does NOT reveal the admin or device credentials.
    return {
        "ip": local_ip(),
        "port": PORT,
        "chunk_size": CHUNK_SIZE,
        "pairing_required": True,
    }


@app.get("/api/admin/bootstrap")
def admin_bootstrap(request: Request):
    # Only a browser running on this PC can retrieve the admin secret.
    if not is_loopback(request):
        raise HTTPException(
            status_code=403,
            detail=f"Open RiftTransfer on this PC using http://127.0.0.1:{PORT}",
        )

    return {
        "admin_token": ADMIN_SECRET,
        "ip": local_ip(),
        "port": PORT,
    }


@app.post("/api/admin/open-folder")
def open_received_folder(request: Request):
    """Open the Received folder in Explorer/Finder on the PC."""
    require_admin(request)
    if not is_loopback(request):
        raise HTTPException(status_code=403, detail="Only available on the PC itself")

    try:
        if sys.platform.startswith("win"):
            os.startfile(str(RECEIVED))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(RECEIVED)])
        else:
            subprocess.Popen(["xdg-open", str(RECEIVED)])
    except Exception as error:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"Could not open the folder: {error}")

    return {"ok": True, "path": str(RECEIVED)}


# ---------------------------------------------------------
# Pairing: PC creates QR; phone requests access; PC approves
# ---------------------------------------------------------

def expire_stale_pairings() -> None:
    now = datetime.now(timezone.utc)
    cutoff = (now - timedelta(minutes=PAIR_REQUEST_MINUTES)).isoformat()
    old = (now - timedelta(days=7)).isoformat()

    with db() as conn:
        conn.execute(
            """
            UPDATE pair_requests
            SET status = 'expired', issued_token = NULL
            WHERE status = 'pending' AND created_at < ?
            """,
            (cutoff,),
        )
        # An approved device that never collected its token should not
        # leave the token sitting in the database.
        conn.execute(
            """
            UPDATE pair_requests SET issued_token = NULL
            WHERE issued_token IS NOT NULL AND created_at < ?
            """,
            (cutoff,),
        )
        conn.execute(
            "DELETE FROM pair_requests WHERE status != 'pending' AND created_at < ?",
            (old,),
        )


@app.get("/api/admin/pairing")
def create_pairing(request: Request, x_rift_admin: Optional[str] = Header(None)):
    require_admin(request)

    global pairing_code, pairing_expires
    pairing_code = secrets.token_urlsafe(9)
    pairing_expires = datetime.now(timezone.utc) + timedelta(minutes=PAIR_CODE_MINUTES)

    url = f"http://{local_ip()}:{PORT}/?pair={pairing_code}"

    qr = qrcode.make(url)
    buffer = io.BytesIO()
    qr.save(buffer, format="PNG")
    qr_data = base64.b64encode(buffer.getvalue()).decode("ascii")

    return {
        "code": pairing_code,
        "expires_at": pairing_expires.isoformat(),
        "url": url,
        "qr_data": f"data:image/png;base64,{qr_data}",
    }


@app.post("/api/pair/request")
def request_pairing(body: PairRequestBody):
    global pairing_code, pairing_expires

    now = datetime.now(timezone.utc)
    if (
        not pairing_code
        or not pairing_expires
        or now > pairing_expires
        or not secrets.compare_digest(body.code, pairing_code)
    ):
        raise HTTPException(status_code=400, detail="Pairing code expired or invalid. Scan a fresh QR code.")

    request_id = uuid.uuid4().hex
    pair_secret = secrets.token_urlsafe(32)

    with db() as conn:
        conn.execute(
            """
            INSERT INTO pair_requests
                (id, secret_hash, name, status, created_at)
            VALUES (?, ?, ?, 'pending', ?)
            """,
            (
                request_id,
                sha256(pair_secret),
                body.device_name.strip()[:80],
                utc_now(),
            ),
        )

    return {
        "request_id": request_id,
        "pair_secret": pair_secret,
        "status": "pending",
        "message": "Waiting for approval on the RiftTransfer PC.",
    }


@app.get("/api/pair/status/{request_id}")
def pairing_status(
    request_id: str,
    x_rift_pair_secret: Optional[str] = Header(None),
):
    if not x_rift_pair_secret:
        raise HTTPException(status_code=401, detail="Pairing request credential missing")

    expire_stale_pairings()

    with db() as conn:
        request_row = conn.execute(
            "SELECT * FROM pair_requests WHERE id = ?",
            (request_id,),
        ).fetchone()

        if (
            not request_row
            or not secrets.compare_digest(
                request_row["secret_hash"],
                sha256(x_rift_pair_secret),
            )
        ):
            raise HTTPException(status_code=404, detail="Pairing request not found")

        status = request_row["status"]

        if status == "pending":
            return {"status": "pending"}

        if status in ("rejected", "expired"):
            return {"status": status}

        if status == "approved" and request_row["issued_token"]:
            token = request_row["issued_token"]
            conn.execute(
                "UPDATE pair_requests SET issued_token = NULL WHERE id = ?",
                (request_id,),
            )
            return {
                "status": "approved",
                "device_token": token,
                "device_id": request_row["device_id"],
            }

        return {"status": "approved", "message": "Device already paired. If this is a new browser, request pairing again."}


@app.get("/api/admin/pair-requests")
def list_pair_requests(request: Request, x_rift_admin: Optional[str] = Header(None)):
    require_admin(request)
    expire_stale_pairings()

    with db() as conn:
        rows = conn.execute(
            """
            SELECT id, name, status, created_at
            FROM pair_requests
            WHERE status = 'pending'
            ORDER BY created_at ASC
            """
        ).fetchall()

    return {"requests": [dict(row) for row in rows]}


@app.post("/api/admin/pair-requests/{request_id}/approve")
def approve_pair_request(
    request_id: str,
    request: Request,
    body: Optional[ApproveBody] = None,
    x_rift_admin: Optional[str] = Header(None),
):
    require_admin(request)

    token = secrets.token_urlsafe(40)
    device_id = uuid.uuid4().hex

    with db() as conn:
        pair_req = conn.execute(
            "SELECT * FROM pair_requests WHERE id = ? AND status = 'pending'",
            (request_id,),
        ).fetchone()

        if not pair_req:
            raise HTTPException(status_code=404, detail="Pending request not found")

        old_device = None
        if body and body.replace_device_id:
            old_device = conn.execute(
                "SELECT * FROM devices WHERE id = ?",
                (body.replace_device_id,),
            ).fetchone()

        can_upload = old_device["can_upload"] if old_device else 1
        can_download = old_device["can_download"] if old_device else 1

        conn.execute(
            """
            INSERT INTO devices
                (id, name, token_hash, can_upload, can_download, created_at, last_seen)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                device_id,
                pair_req["name"],
                sha256(token),
                can_upload,
                can_download,
                utc_now(),
                utc_now(),
            ),
        )

        partners: list[str] = []
        if old_device:
            partners = [
                row["other"]
                for row in conn.execute(
                    """
                    SELECT CASE WHEN device_a = ? THEN device_b ELSE device_a END AS other
                    FROM device_links
                    WHERE device_a = ? OR device_b = ?
                    """,
                    (old_device["id"], old_device["id"], old_device["id"]),
                ).fetchall()
            ]

            # Hand the old entry's files to the new one, then drop the old entry.
            conn.execute(
                "UPDATE files SET owner_device_id = ? WHERE owner_device_id = ?",
                (device_id, old_device["id"]),
            )
            conn.execute(
                "UPDATE files SET target_device_id = ? WHERE target_device_id = ?",
                (device_id, old_device["id"]),
            )
            conn.execute("DELETE FROM devices WHERE id = ?", (old_device["id"],))

            # The new entry keeps whatever the old one was connected to.
            for other in partners:
                conn.execute(
                    "INSERT OR IGNORE INTO device_links (device_a, device_b) VALUES (?, ?)",
                    ordered_pair(device_id, other),
                )

        conn.execute(
            """
            UPDATE pair_requests
            SET status = 'approved', device_id = ?, issued_token = ?
            WHERE id = ?
            """,
            (device_id, token, request_id),
        )

    return {"ok": True, "device_id": device_id, "replaced": bool(old_device)}


@app.post("/api/admin/pair-requests/{request_id}/reject")
def reject_pair_request(
    request_id: str,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
):
    require_admin(request)

    with db() as conn:
        result = conn.execute(
            """
            UPDATE pair_requests
            SET status = 'rejected', issued_token = NULL
            WHERE id = ? AND status = 'pending'
            """,
            (request_id,),
        )

    if result.rowcount == 0:
        raise HTTPException(status_code=404, detail="Pending request not found")

    return {"ok": True}


# ---------------------------------------------------------
# Device management and permissions
# ---------------------------------------------------------

@app.get("/api/admin/devices")
def list_devices(request: Request, x_rift_admin: Optional[str] = Header(None)):
    require_admin(request)

    with db() as conn:
        rows = conn.execute(
            "SELECT * FROM devices ORDER BY created_at DESC"
        ).fetchall()
        link_rows = conn.execute(
            "SELECT device_a, device_b FROM device_links"
        ).fetchall()

    links: dict[str, list[str]] = {}
    for link in link_rows:
        links.setdefault(link["device_a"], []).append(link["device_b"])
        links.setdefault(link["device_b"], []).append(link["device_a"])

    return {
        "devices": [
            {**public_device(row), "links": links.get(row["id"], [])}
            for row in rows
        ]
    }


@app.get("/api/devices/me")
def my_device(x_rift_device_token: Optional[str] = Header(None)):
    device = get_device(x_rift_device_token)
    return {"device": public_device(device)}


@app.get("/api/devices/peers")
def list_peers(x_rift_device_token: Optional[str] = Header(None)):
    """The devices the PC owner has connected this phone to (files go through the PC)."""
    me = get_device(x_rift_device_token)

    with db() as conn:
        rows = conn.execute(
            """
            SELECT d.id, d.name FROM devices d
            JOIN device_links l
              ON (l.device_a = ? AND l.device_b = d.id)
              OR (l.device_b = ? AND l.device_a = d.id)
            WHERE d.can_download = 1
            ORDER BY d.name COLLATE NOCASE
            """,
            (me["id"], me["id"]),
        ).fetchall()

    return {"peers": [{"id": row["id"], "name": row["name"]} for row in rows]}


@app.patch("/api/admin/devices/{device_id}/permissions")
def update_device_permissions(
    device_id: str,
    body: PermissionBody,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
):
    require_admin(request)

    with db() as conn:
        result = conn.execute(
            """
            UPDATE devices
            SET can_upload = ?, can_download = ?
            WHERE id = ?
            """,
            (int(body.can_upload), int(body.can_download), device_id),
        )

    if result.rowcount == 0:
        raise HTTPException(status_code=404, detail="Device not found")

    return {"ok": True}


@app.put("/api/admin/links")
def set_link(
    body: LinkBody,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
):
    """Connect two devices so they can send files to each other (or undo it)."""
    require_admin(request)

    if body.device_a == body.device_b:
        raise HTTPException(status_code=400, detail="Choose two different devices")

    with db() as conn:
        found = conn.execute(
            "SELECT COUNT(*) AS n FROM devices WHERE id IN (?, ?)",
            (body.device_a, body.device_b),
        ).fetchone()["n"]

        if found != 2:
            raise HTTPException(status_code=404, detail="Device not found")

        pair = ordered_pair(body.device_a, body.device_b)
        if body.linked:
            conn.execute(
                "INSERT OR IGNORE INTO device_links (device_a, device_b) VALUES (?, ?)",
                pair,
            )
        else:
            conn.execute(
                "DELETE FROM device_links WHERE device_a = ? AND device_b = ?",
                pair,
            )

    return {"ok": True}


@app.delete("/api/admin/devices/{device_id}")
def revoke_device(
    device_id: str,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
):
    require_admin(request)

    with db() as conn:
        result = conn.execute(
            "DELETE FROM devices WHERE id = ?",
            (device_id,),
        )

        # Do not leave stale file shares pointing at a revoked device.
        conn.execute(
            "UPDATE files SET target_device_id = NULL WHERE target_device_id = ?",
            (device_id,),
        )

    if result.rowcount == 0:
        raise HTTPException(status_code=404, detail="Device not found")

    return {"ok": True}


# ---------------------------------------------------------
# Uploads: chunked and resumable, 4 MiB per chunk
# ---------------------------------------------------------

def expected_chunk_count(size: int) -> int:
    return (size + CHUNK_SIZE - 1) // CHUNK_SIZE


def chunk_length(size: int, index: int) -> int:
    return min(CHUNK_SIZE, size - index * CHUNK_SIZE)


def chunk_file(session: dict, index: int) -> Path:
    return Path(session["upload_dir"]) / f"{index:08d}.chunk"


def received_chunks(session: dict) -> list[int]:
    """Chunks that are fully on disk (checked by size, so half-written ones do not count)."""
    done = []
    for index in range(expected_chunk_count(session["size"])):
        try:
            if chunk_file(session, index).stat().st_size == chunk_length(session["size"], index):
                done.append(index)
        except OSError:
            continue
    return done


def get_session(upload_id: str) -> dict:
    session = upload_sessions.get(upload_id)
    if session:
        return session

    # Only accept ids that look like the ones we create.
    if not re.fullmatch(r"[0-9a-f]{32}", upload_id):
        raise HTTPException(status_code=404, detail="Upload session expired or not found")

    directory = PARTIALS / upload_id
    meta_path = directory / "meta.json"
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        session = {
            "filename": str(meta["filename"]),
            "size": int(meta["size"]),
            "owner_device_id": meta.get("owner_device_id"),
            "target_device_id": meta.get("target_device_id"),
            "upload_dir": str(directory),
        }
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(status_code=404, detail="Upload session expired or not found")

    upload_sessions[upload_id] = session
    return session


def ensure_session_owner(session: dict, device: Optional[sqlite3.Row]) -> None:
    # Only the same device (or the PC admin) that started an upload may continue it.
    expected_owner = device["id"] if device else None
    if session["owner_device_id"] != expected_owner:
        raise HTTPException(status_code=403, detail="Upload belongs to another session")


@app.post("/api/upload/start")
def upload_start(
    body: UploadStartBody,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
    x_rift_device_token: Optional[str] = Header(None),
):
    role, device = authenticate(
        request,
        x_rift_admin,
        x_rift_device_token,
        upload=True,
    )

    # The PC and paired phones may both address a file to another device.
    target_id = body.target_device_id or None

    if target_id:
        if device and target_id == device["id"]:
            raise HTTPException(status_code=400, detail="Choose a different device to send to")

        with db() as conn:
            target = conn.execute(
                "SELECT id, can_download FROM devices WHERE id = ?",
                (target_id,),
            ).fetchone()
            connected = (
                device is not None
                and target is not None
                and are_linked(conn, device["id"], target_id)
            )

        if not target:
            raise HTTPException(status_code=404, detail="Target device not found")
        if not target["can_download"]:
            raise HTTPException(status_code=403, detail="That device cannot receive files")
        if device is not None and not connected:
            raise HTTPException(
                status_code=403,
                detail="That device is not connected to yours. Ask the PC owner to connect them.",
            )

    upload_id = uuid.uuid4().hex
    upload_dir = PARTIALS / upload_id
    upload_dir.mkdir(parents=True, exist_ok=False)

    meta = {
        "filename": clean_filename(body.filename),
        "size": body.size,
        "owner_device_id": device["id"] if device else None,
        "target_device_id": target_id,
    }
    (upload_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    upload_sessions[upload_id] = {**meta, "upload_dir": str(upload_dir)}

    return {
        "upload_id": upload_id,
        "chunk_size": CHUNK_SIZE,
        "chunks_expected": expected_chunk_count(body.size),
    }


@app.get("/api/upload/status/{upload_id}")
def upload_status(
    upload_id: str,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
    x_rift_device_token: Optional[str] = Header(None),
):
    """Which chunks does the server already have? Lets a client resume."""
    role, device = authenticate(
        request,
        x_rift_admin,
        x_rift_device_token,
        upload=True,
    )

    session = get_session(upload_id)
    ensure_session_owner(session, device)

    return {
        "upload_id": upload_id,
        "filename": session["filename"],
        "size": session["size"],
        "chunk_size": CHUNK_SIZE,
        "chunks_expected": expected_chunk_count(session["size"]),
        "received": received_chunks(session),
    }


@app.put("/api/upload/chunk/{upload_id}/{chunk_index}")
async def upload_chunk(
    upload_id: str,
    chunk_index: int,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
    x_rift_device_token: Optional[str] = Header(None),
):
    role, device = authenticate(
        request,
        x_rift_admin,
        x_rift_device_token,
        upload=True,
    )

    session = get_session(upload_id)
    ensure_session_owner(session, device)

    if chunk_index < 0 or chunk_index >= expected_chunk_count(session["size"]):
        raise HTTPException(status_code=400, detail="Invalid chunk index")

    data = await request.body()
    if len(data) > CHUNK_SIZE:
        raise HTTPException(status_code=413, detail="Chunk exceeds maximum size")
    if len(data) != chunk_length(session["size"], chunk_index):
        raise HTTPException(status_code=400, detail="Chunk has the wrong size")

    def write_chunk() -> None:
        # Write to a temporary name first, so a crash never leaves a
        # half-written chunk that looks complete.
        final = chunk_file(session, chunk_index)
        temp = final.with_suffix(".tmp")
        temp.write_bytes(data)
        temp.replace(final)

    await run_in_threadpool(write_chunk)

    return {"ok": True, "chunk": chunk_index, "bytes": len(data)}


@app.post("/api/upload/finish")
def upload_finish(
    body: UploadFinishBody,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
    x_rift_device_token: Optional[str] = Header(None),
):
    role, device = authenticate(
        request,
        x_rift_admin,
        x_rift_device_token,
        upload=True,
    )
    expected_owner = device["id"] if device else None

    # If the answer got lost on a weak connection and the client asks again,
    # repeat the answer instead of failing.
    done = completed_uploads.get(body.upload_id)
    if done and done["owner"] == expected_owner:
        return done["result"]

    session = get_session(body.upload_id)
    ensure_session_owner(session, device)

    total = expected_chunk_count(session["size"])
    have = set(received_chunks(session))
    missing = [index for index in range(total) if index not in have]
    if missing:
        raise HTTPException(
            status_code=400,
            detail=f"Upload incomplete: {len(missing)} chunk(s) missing",
        )

    upload_dir = Path(session["upload_dir"])
    final_path: Optional[Path] = None

    try:
        disk_name, output = open_unique(session["filename"])
        final_path = RECEIVED / disk_name

        with output:
            for index in range(total):
                with chunk_file(session, index).open("rb") as chunk:
                    shutil.copyfileobj(chunk, output)

        if final_path.stat().st_size != session["size"]:
            raise HTTPException(status_code=400, detail="File size validation failed")

        file_id = uuid.uuid4().hex
        filename = session["filename"]
        content_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"

        with db() as conn:
            conn.execute(
                """
                INSERT INTO files
                    (id, filename, disk_name, size, content_type,
                     owner_device_id, target_device_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    file_id,
                    filename,
                    disk_name,
                    session["size"],
                    content_type,
                    session["owner_device_id"],
                    session["target_device_id"],
                    utc_now(),
                ),
            )
    except BaseException:
        # Keep the partial chunks so the client can retry the finish step.
        if final_path is not None:
            final_path.unlink(missing_ok=True)
        raise

    shutil.rmtree(upload_dir, ignore_errors=True)
    upload_sessions.pop(body.upload_id, None)

    result = {
        "ok": True,
        "file_id": file_id,
        "filename": filename,
        "size": session["size"],
    }
    completed_uploads[body.upload_id] = {"owner": expected_owner, "result": result}
    if len(completed_uploads) > 200:
        completed_uploads.pop(next(iter(completed_uploads)))

    return result


# ---------------------------------------------------------
# File list, sharing, and secure downloads
# ---------------------------------------------------------

FILE_COLUMNS = """
    f.id, f.filename, f.size, f.content_type,
    f.owner_device_id, f.target_device_id, f.created_at,
    o.name AS owner_name, t.name AS target_name
"""

FILE_JOINS = """
    FROM files f
    LEFT JOIN devices o ON o.id = f.owner_device_id
    LEFT JOIN devices t ON t.id = f.target_device_id
"""


@app.get("/api/files")
def list_files(
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
    x_rift_device_token: Optional[str] = Header(None),
):
    role, device = authenticate(request, x_rift_admin, x_rift_device_token)

    with db() as conn:
        if role == "admin":
            rows = conn.execute(
                f"SELECT {FILE_COLUMNS} {FILE_JOINS} ORDER BY f.created_at DESC"
            ).fetchall()
        else:
            rows = conn.execute(
                f"""
                SELECT {FILE_COLUMNS} {FILE_JOINS}
                WHERE f.owner_device_id = ? OR f.target_device_id = ?
                ORDER BY f.created_at DESC
                """,
                (device["id"], device["id"]),
            ).fetchall()

    return {"files": [dict(row) for row in rows]}


@app.post("/api/admin/files/{file_id}/share")
def share_file(
    file_id: str,
    body: ShareBody,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
):
    require_admin(request)

    with db() as conn:
        target = conn.execute(
            "SELECT id, can_download FROM devices WHERE id = ?",
            (body.device_id,),
        ).fetchone()

        if not target:
            raise HTTPException(status_code=404, detail="Device not found")
        if not target["can_download"]:
            raise HTTPException(status_code=403, detail="Receiving is disabled for that device")

        result = conn.execute(
            "UPDATE files SET target_device_id = ? WHERE id = ?",
            (body.device_id, file_id),
        )

    if result.rowcount == 0:
        raise HTTPException(status_code=404, detail="File not found")

    return {"ok": True}


@app.delete("/api/admin/files/{file_id}/share")
def unshare_file(
    file_id: str,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
):
    require_admin(request)

    with db() as conn:
        result = conn.execute(
            "UPDATE files SET target_device_id = NULL WHERE id = ?",
            (file_id,),
        )

    if result.rowcount == 0:
        raise HTTPException(status_code=404, detail="File not found")

    return {"ok": True}


def serve_file(item: sqlite3.Row) -> FileResponse:
    disk_path = RECEIVED / item["disk_name"]

    if not disk_path.is_file():
        raise HTTPException(status_code=404, detail="File data is missing")

    return FileResponse(
        path=disk_path,
        filename=item["filename"],
        media_type=item["content_type"] or "application/octet-stream",
    )


@app.get("/api/download/{file_id}")
def download_file(
    file_id: str,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
    x_rift_device_token: Optional[str] = Header(None),
):
    role, device = authenticate(
        request,
        x_rift_admin,
        x_rift_device_token,
        download=(not bool(x_rift_admin)),
    )

    return serve_file(get_file_for_user(file_id, role, device))


@app.post("/api/download-ticket/{file_id}")
def create_download_ticket(
    file_id: str,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
    x_rift_device_token: Optional[str] = Header(None),
):
    """Short-lived link so the browser can stream a big file straight to disk
    instead of loading all of it into memory first."""
    role, device = authenticate(
        request,
        x_rift_admin,
        x_rift_device_token,
        download=(not bool(x_rift_admin)),
    )

    get_file_for_user(file_id, role, device)

    now = time.time()
    for key in [k for k, v in download_tickets.items() if v["expires"] < now]:
        download_tickets.pop(key, None)

    ticket = secrets.token_urlsafe(24)
    download_tickets[ticket] = {
        "file_id": file_id,
        "expires": now + DOWNLOAD_TICKET_SECONDS,
    }

    return {"url": f"/api/dl/{ticket}", "expires_in": DOWNLOAD_TICKET_SECONDS}


@app.get("/api/dl/{ticket}")
def download_with_ticket(ticket: str):
    info_row = download_tickets.get(ticket)
    if not info_row or info_row["expires"] < time.time():
        raise HTTPException(status_code=404, detail="This download link has expired")

    with db() as conn:
        item = conn.execute(
            "SELECT * FROM files WHERE id = ?",
            (info_row["file_id"],),
        ).fetchone()

    if not item:
        raise HTTPException(status_code=404, detail="File not found")

    return serve_file(item)


@app.delete("/api/admin/files/{file_id}")
def delete_file(
    file_id: str,
    request: Request,
    x_rift_admin: Optional[str] = Header(None),
):
    require_admin(request)

    with db() as conn:
        item = conn.execute(
            "SELECT disk_name FROM files WHERE id = ?",
            (file_id,),
        ).fetchone()

        if not item:
            raise HTTPException(status_code=404, detail="File not found")

        conn.execute("DELETE FROM files WHERE id = ?", (file_id,))

    (RECEIVED / item["disk_name"]).unlink(missing_ok=True)
    return {"ok": True}


# ---------------------------------------------------------
# Run
# ---------------------------------------------------------

class QuietPolling(logging.Filter):
    """Hide the dashboard's constant background requests from the console."""

    NOISY = (
        "GET /api/files",
        "GET /api/admin/devices",
        "GET /api/admin/pair-requests",
        "GET /api/devices/",
        "GET /api/info",
        "GET /favicon.ico",
        "GET /web/",
        "GET /manifest.webmanifest",
    )

    def filter(self, record: logging.LogRecord) -> bool:
        message = record.getMessage()
        return not any(f'"{pattern}' in message for pattern in self.NOISY)


def port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def open_dashboard_soon() -> None:
    if os.environ.get("RIFT_NO_BROWSER"):
        return
    threading.Timer(
        1.5,
        lambda: webbrowser.open(f"http://127.0.0.1:{PORT}"),
    ).start()


if __name__ == "__main__":
    print()
    print("RiftTransfer is starting...")
    print(f"On this PC: http://127.0.0.1:{PORT}")
    print(f"On your Wi-Fi: http://{local_ip()}:{PORT}")
    print(f"Received files are saved in: {RECEIVED}")
    print("The admin secret is stored in .rift_admin_secret.")
    print("Keep that file private. Do not send it to paired devices.")
    print()

    if port_in_use(PORT):
        print("RiftTransfer is already running on this PC. Opening it now.")
        if not os.environ.get("RIFT_NO_BROWSER"):
            webbrowser.open(f"http://127.0.0.1:{PORT}")
        sys.exit(0)

    open_dashboard_soon()

    config = uvicorn.Config(
        app,
        host=HOST,
        port=PORT,
        log_level="info",
        http="h11",
        ws="none",
        loop="asyncio",
        lifespan="on",
    )
    logging.getLogger("uvicorn.access").addFilter(QuietPolling())
    uvicorn.Server(config).run()
