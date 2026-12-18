#!/usr/bin/env python3
"""
Gemini Web Image MCP Server v1.5.4 (Stdio + Local WebSocket/HTTP Bridge)

架构：
  MCP Client (Antigravity / Cursor / Claude Desktop / etc.)
      <-- stdio JSON-RPC -->
  server.py (FastMCP + aiohttp Bridge on 127.0.0.1:18923)
      └── WebSocket (/ws) --> Chrome MV3 Extension (v1.5.11 无冻结轮询 + 独立标签页池)
          └── https://gemini.google.com

核心特性：
- 1 对 1 固定对话绑定：按 session_id 绑定专属独立标签页，既不跨对话串图也不刷屏新建多余对话。
- 高并发 + Leader/Follower 多窗口无缝接力：零端口冲突，所有窗口自动共享扩展连接。
- 原生无损 RGBA PNG 落盘：自动将网页版 WEBP 原图无损封装为标准 RGBA PNG（不修改任何像素）。
"""

from __future__ import annotations

import asyncio
import atexit
import base64
import ctypes
import hashlib
import json
import logging
import mimetypes
import os
import struct
import sys
import threading
import time
import uuid
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from typing import Any

import aiohttp
from aiohttp import web
from mcp.server.fastmcp import FastMCP

try:
    from PIL import Image as PILImage
except ImportError:
    PILImage = None

SERVER_VERSION = "1.5.6"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = int(os.environ.get("GEMINI_WEB_IMAGE_PORT", "18923"))
MAX_CONCURRENCY = max(1, int(os.environ.get("GEMINI_WEB_IMAGE_MAX_CONCURRENCY", "10")))
MAX_PAYLOAD_BYTES = 256 * 1024 * 1024  # 256 MB，支持多张 4K/超高清原图无损回传

LOG_DIR = Path(__file__).resolve().parent
LOG_FILE = LOG_DIR / "bridge.log"

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    handlers=[
        logging.StreamHandler(sys.stderr),
        logging.FileHandler(LOG_FILE, encoding="utf-8"),
    ],
)


class _DropDiscoverNoise(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        return "server/discover" not in record.getMessage()


for _h in logging.getLogger().handlers:
    _h.addFilter(_DropDiscoverNoise())

logger = logging.getLogger("gemini-web-image")


class _Win32OffscreenWaker:
    """Windows 专属：将最小化的 Chrome 窗口原子瞬移至屏幕可视区外并压底（HWND_BOTTOM）短暂唤醒合成器，
    操作完成后 100% 还原原始 WINDOWPLACEMENT（含最大化记忆）并重新最小化；
    内置 12 秒看门狗与 atexit 兜底，绝不闪屏、绝不丢窗、绝不抢前台焦点。
    """

    def __init__(self) -> None:
        self._supported = sys.platform == "win32"
        self._lock = threading.Lock()
        self._orig_by_hwnd: dict[int, Any] = {}
        self._refcount_by_hwnd: dict[int, int] = {}
        self._tokens: dict[str, tuple[list[int], threading.Timer]] = {}

        if self._supported:
            from ctypes import wintypes

            class POINT(ctypes.Structure):
                _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

            class RECT(ctypes.Structure):
                _fields_ = [
                    ("left", ctypes.c_long),
                    ("top", ctypes.c_long),
                    ("right", ctypes.c_long),
                    ("bottom", ctypes.c_long),
                ]

            class WINDOWPLACEMENT(ctypes.Structure):
                _fields_ = [
                    ("length", wintypes.UINT),
                    ("flags", wintypes.UINT),
                    ("showCmd", wintypes.UINT),
                    ("ptMinPosition", POINT),
                    ("ptMaxPosition", POINT),
                    ("rcNormalPosition", RECT),
                ]

            self._wintypes = wintypes
            self._RECT = RECT
            self._WINDOWPLACEMENT = WINDOWPLACEMENT
            self._user32 = ctypes.windll.user32
            atexit.register(self.restore_all)

    def _find_minimized_chrome_hwnds(self, title_hint: str = "") -> list[int]:
        if not self._supported:
            return []
        user32 = self._user32
        wintypes = self._wintypes
        matched: list[tuple[int, str]] = []

        @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
        def enum_cb(hwnd: int, _lparam: int) -> bool:
            if not user32.IsWindowVisible(hwnd) or not user32.IsIconic(hwnd):
                return True
            cls = ctypes.create_unicode_buffer(128)
            user32.GetClassNameW(hwnd, cls, 128)
            if cls.value != "Chrome_WidgetWin_1":
                return True
            tlen = user32.GetWindowTextLengthW(hwnd)
            if tlen <= 0:
                return True
            buf = ctypes.create_unicode_buffer(tlen + 1)
            user32.GetWindowTextW(hwnd, buf, tlen + 1)
            title = buf.value
            if "Chrome" in title or "Gemini" in title:
                matched.append((int(hwnd), title))
            return True

        user32.EnumWindows(enum_cb, 0)
        if not matched:
            return []
        hint = (title_hint or "").strip().lower()
        if hint:
            exact = [h for h, t in matched if hint in t.lower()]
            if exact:
                return exact
        return [h for h, _ in matched]

    def _restore_hwnd_locked(self, hwnd: int) -> None:
        orig = self._orig_by_hwnd.pop(hwnd, None)
        self._refcount_by_hwnd.pop(hwnd, None)
        if orig is None:
            return
        user32 = self._user32
        if not user32.IsWindow(hwnd):
            return
        fg_hwnd = int(user32.GetForegroundWindow() or 0)
        wp = self._WINDOWPLACEMENT()
        wp.length = ctypes.sizeof(self._WINDOWPLACEMENT)
        wp.flags = orig.flags
        wp.ptMinPosition = orig.ptMinPosition
        wp.ptMaxPosition = orig.ptMaxPosition
        wp.rcNormalPosition = orig.rcNormalPosition
        if fg_hwnd == hwnd:
            WPF_RESTORETOMAXIMIZED = 0x0002
            wp.showCmd = 3 if (orig.flags & WPF_RESTORETOMAXIMIZED) else 1
        else:
            wp.showCmd = 7  # SW_SHOWMINNOACTIVE
        user32.SetWindowPlacement(hwnd, ctypes.byref(wp))

    def wake_offscreen(self, title_hint: str = "", max_hold_seconds: float = 12.0) -> dict[str, Any]:
        if not self._supported:
            return {"ok": True, "supported": False, "woken": False}
        user32 = self._user32
        wintypes = self._wintypes
        with self._lock:
            target_hwnds = list(self._orig_by_hwnd.keys())
            for h in self._find_minimized_chrome_hwnds(title_hint):
                if h not in target_hwnds:
                    target_hwnds.append(h)
            if not target_hwnds:
                return {"ok": True, "supported": True, "woken": False, "reason": "not_minimized"}

            SM_XVIRTUALSCREEN = 76
            vleft = int(user32.GetSystemMetrics(SM_XVIRTUALSCREEN))
            HWND_BOTTOM = wintypes.HWND(1)
            SWP_NOACTIVATE = 0x0010
            SWP_NOSIZE = 0x0001
            SWP_NOOWNERZORDER = 0x0200

            woken_hwnds: list[int] = []
            for hwnd in target_hwnds:
                if hwnd not in self._orig_by_hwnd:
                    wp_orig = self._WINDOWPLACEMENT()
                    wp_orig.length = ctypes.sizeof(self._WINDOWPLACEMENT)
                    if not user32.GetWindowPlacement(hwnd, ctypes.byref(wp_orig)):
                        continue
                    self._orig_by_hwnd[hwnd] = wp_orig
                    w = max(1280, wp_orig.rcNormalPosition.right - wp_orig.rcNormalPosition.left)
                    h = max(820, wp_orig.rcNormalPosition.bottom - wp_orig.rcNormalPosition.top)
                    off_left = vleft - w - 3200
                    off_top = -3200 - h
                    wp_off = self._WINDOWPLACEMENT()
                    wp_off.length = ctypes.sizeof(self._WINDOWPLACEMENT)
                    wp_off.flags = 0
                    wp_off.showCmd = 4  # SW_SHOWNOACTIVATE
                    wp_off.ptMinPosition = wp_orig.ptMinPosition
                    wp_off.ptMaxPosition = wp_orig.ptMaxPosition
                    wp_off.rcNormalPosition = self._RECT(off_left, off_top, off_left + w, off_top + h)
                    user32.SetWindowPlacement(hwnd, ctypes.byref(wp_off))
                    user32.SetWindowPos(
                        hwnd,
                        HWND_BOTTOM,
                        off_left,
                        off_top,
                        0,
                        0,
                        SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOOWNERZORDER,
                    )
                self._refcount_by_hwnd[hwnd] = self._refcount_by_hwnd.get(hwnd, 0) + 1
                woken_hwnds.append(hwnd)

            if not woken_hwnds:
                return {"ok": True, "supported": True, "woken": False, "reason": "placement_failed"}

            token = f"w32_{uuid.uuid4().hex[:10]}"
            hold_sec = max(3.0, min(float(max_hold_seconds), 20.0))
            timer = threading.Timer(hold_sec, self.restore, args=(token,))
            timer.daemon = True
            timer.start()
            self._tokens[token] = (woken_hwnds, timer)
            return {"ok": True, "supported": True, "woken": True, "token": token, "hwndCount": len(woken_hwnds)}

    def restore(self, token: str) -> dict[str, Any]:
        if not self._supported:
            return {"ok": True, "supported": False, "restored": False}
        with self._lock:
            entry = self._tokens.pop(token, None)
            if not entry:
                return {"ok": True, "supported": True, "restored": False}
            hwnds, timer = entry
            timer.cancel()
            restored_count = 0
            for hwnd in hwnds:
                cnt = self._refcount_by_hwnd.get(hwnd, 1) - 1
                if cnt <= 0:
                    self._restore_hwnd_locked(hwnd)
                    restored_count += 1
                else:
                    self._refcount_by_hwnd[hwnd] = cnt
            return {"ok": True, "supported": True, "restored": True, "restoredCount": restored_count}

    def restore_all(self) -> None:
        if not self._supported:
            return
        with self._lock:
            for _token, (_hwnds, timer) in list(self._tokens.items()):
                timer.cancel()
            self._tokens.clear()
            for hwnd in list(self._orig_by_hwnd.keys()):
                self._restore_hwnd_locked(hwnd)


_win32_waker = _Win32OffscreenWaker()


def _detect_image_info(raw: bytes) -> tuple[str, tuple[int, int] | None]:
    """根据二进制魔数识别真实图片格式与宽高。"""
    if len(raw) >= 24 and raw[:8] == b"\x89PNG\r\n\x1a\n":
        w, h = struct.unpack(">II", raw[16:24])
        return ".png", (w, h)
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return ".webp", None
    if len(raw) >= 3 and raw[:3] == b"\xff\xd8\xff":
        return ".jpg", None
    if len(raw) >= 6 and raw[:6] in (b"GIF87a", b"GIF89a"):
        w, h = struct.unpack("<HH", raw[6:10])
        return ".gif", (w, h)
    return ".png", None


def _load_reference_images(paths: list[str] | None) -> list[dict[str, Any]]:
    """读取本地参考图片并编码为 Base64 传给扩展上传。"""
    if not paths:
        return []
    result: list[dict[str, Any]] = []
    for raw_path in paths:
        p = Path(raw_path).expanduser().resolve()
        if not p.is_file():
            raise FileNotFoundError(f"参考图不存在: {p}")
        data = p.read_bytes()
        mime, _ = mimetypes.guess_type(str(p))
        if not mime or not mime.startswith("image/"):
            ext, _ = _detect_image_info(data)
            mime = {
                ".png": "image/png",
                ".jpg": "image/jpeg",
                ".webp": "image/webp",
                ".gif": "image/gif",
            }.get(ext, "image/png")
        result.append(
            {
                "name": p.name,
                "mimeType": mime,
                "base64": base64.b64encode(data).decode("ascii"),
            }
        )
    return result


def _derive_project_session_id(output_path: str) -> str:
    """当未传 session_id 时，按真实项目根目录或输出父目录自动隔离会话。"""
    target = Path(output_path).expanduser().resolve()
    base_dir = target if target.is_dir() else target.parent
    markers = (".git", "project.godot", "package.json", "pyproject.toml", "ProjectSettings")
    anchor_dir = base_dir
    for candidate in (base_dir, *base_dir.parents):
        if any((candidate / m).exists() for m in markers):
            anchor_dir = candidate
            break
    digest = hashlib.sha1(str(anchor_dir).lower().encode("utf-8")).hexdigest()[:10]
    return f"auto_{digest}"


def _resolve_output_targets(
    output_path: str, count: int, detected_exts: list[str]
) -> list[Path]:
    """根据用户传入的文件路径或目录路径，生成每张图片的最终保存路径。"""
    target = Path(output_path).expanduser().resolve()
    known_exts = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
    is_dir_target = (
        target.is_dir()
        or (target.suffix.lower() not in known_exts and str(output_path).endswith(("\\", "/")))
        or (not target.suffix)
    )

    if is_dir_target:
        target.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d_%H%M%S")
        paths: list[Path] = []
        for idx in range(count):
            ext = detected_exts[idx] if idx < len(detected_exts) else ".png"
            suffix = f"_{idx + 1}" if count > 1 else ""
            paths.append(target / f"gemini_{stamp}{suffix}{ext}")
        return paths

    target.parent.mkdir(parents=True, exist_ok=True)
    stem = target.stem
    user_ext = target.suffix or ".png"
    paths = []
    for idx in range(count):
        if idx == 0:
            paths.append(target.with_suffix(user_ext))
        else:
            paths.append(target.with_name(f"{stem}_{idx + 1}{user_ext}"))
    return paths


class GeminiBridge:
    """管理 Chrome 扩展 WebSocket 连接与 Leader/Follower 自动复用。"""

    def __init__(self, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT) -> None:
        self.host = host
        self.port = port
        self.mode: str = "init"  # "leader" | "follower"
        self.runner: web.AppRunner | None = None
        self.ws: web.WebSocketResponse | None = None
        self.ext_info: dict[str, Any] = {}
        self.last_seen: float = 0.0
        self.pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._concurrency_sem = asyncio.Semaphore(MAX_CONCURRENCY)
        self._session_locks: dict[str, asyncio.Lock] = {}

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    @property
    def extension_connected(self) -> bool:
        return self.ws is not None and not self.ws.closed

    def _get_session_lock(self, session_id: str | None) -> asyncio.Lock | None:
        if not session_id:
            return None
        lock = self._session_locks.get(session_id)
        if lock is None:
            lock = asyncio.Lock()
            self._session_locks[session_id] = lock
        return lock

    async def start(self) -> None:
        app = web.Application(client_max_size=MAX_PAYLOAD_BYTES)
        app.router.add_get("/ws", self._handle_ws)
        app.router.add_get("/health", self._handle_health)
        app.router.add_post("/api/command", self._handle_http_command)
        app.router.add_post("/api/win32_window", self._handle_win32_window)

        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, self.host, self.port)
        try:
            await site.start()
            self.runner = runner
            self.mode = "leader"
            logger.info(
                "Bridge 启动成功 [Leader v%s] ws://%s:%d/ws (最大并发=%d)",
                SERVER_VERSION,
                self.host,
                self.port,
                MAX_CONCURRENCY,
            )
        except OSError as exc:
            await runner.cleanup()
            self.mode = "follower"
            logger.info(
                "端口 %d 已被现有实例占用，自动切换为 [Follower] 复用模式 (%s)",
                self.port,
                exc,
            )

    async def stop(self) -> None:
        for fut in self.pending.values():
            if not fut.done():
                fut.set_exception(RuntimeError("Bridge 正在关闭"))
        self.pending.clear()
        if self.ws and not self.ws.closed:
            await self.ws.close()
        if self.runner:
            await self.runner.cleanup()
            self.runner = None

    async def _handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(
            max_msg_size=MAX_PAYLOAD_BYTES,
            heartbeat=25.0,
        )
        await ws.prepare(request)

        if self.ws and not self.ws.closed:
            try:
                await self.ws.close(code=1000, message=b"replaced")
            except Exception:
                pass
        self.ws = ws
        self.last_seen = time.time()
        logger.info("Chrome 扩展已连接 WebSocket")

        try:
            async for msg in ws:
                self.last_seen = time.time()
                if msg.type == aiohttp.WSMsgType.TEXT:
                    try:
                        data = json.loads(msg.data)
                    except json.JSONDecodeError:
                        logger.warning("收到无法解析的 JSON 消息")
                        continue
                    await self._on_ws_message(data)
                elif msg.type == aiohttp.WSMsgType.ERROR:
                    logger.warning("WebSocket 错误: %s", ws.exception())
        finally:
            if self.ws is ws:
                self.ws = None
                logger.info("Chrome 扩展 WebSocket 已断开")
                for req_id, fut in list(self.pending.items()):
                    if not fut.done():
                        fut.set_exception(
                            RuntimeError("任务执行期间 Chrome 扩展断开连接，请检查扩展是否仍在运行")
                        )
                    self.pending.pop(req_id, None)
        return ws

    async def _on_ws_message(self, data: dict[str, Any]) -> None:
        msg_type = data.get("type")
        if msg_type == "hello":
            self.ext_info = {
                "version": data.get("version"),
                "geminiTabs": data.get("geminiTabs", []),
                "managedSessions": data.get("managedSessions", []),
                "connectedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
            }
            logger.info(
                "扩展握手完成: version=%s tabs=%d managedSessions=%d",
                self.ext_info.get("version"),
                len(self.ext_info.get("geminiTabs") or []),
                len(self.ext_info.get("managedSessions") or []),
            )
            return
        if msg_type == "ping":
            if self.ws and not self.ws.closed:
                await self.ws.send_json({"type": "pong", "ts": time.time()})
            return
        if msg_type == "tabs_update":
            self.ext_info["geminiTabs"] = data.get("geminiTabs", [])
            if "managedSessions" in data:
                self.ext_info["managedSessions"] = data["managedSessions"]
            return
        if msg_type == "progress":
            logger.info(
                "[任务进度 %s] %s",
                data.get("requestId", "?"),
                data.get("message", ""),
            )
            return
        if msg_type == "result":
            req_id = data.get("requestId")
            fut = self.pending.pop(req_id, None)
            if fut and not fut.done():
                fut.set_result(data)

    def _local_status(self) -> dict[str, Any]:
        connected = self.extension_connected
        return {
            "ok": True,
            "serverVersion": SERVER_VERSION,
            "mode": self.mode,
            "bridgeUrl": f"ws://{self.host}:{self.port}/ws",
            "maxConcurrency": MAX_CONCURRENCY,
            "activeRequests": len(self.pending),
            "extensionConnected": connected,
            "lastSeenSecondsAgo": round(time.time() - self.last_seen, 1)
            if self.last_seen
            else None,
            "extensionInfo": self.ext_info if connected else None,
        }

    async def _handle_health(self, _request: web.Request) -> web.Response:
        return web.json_response(self._local_status())

    async def _handle_http_command(self, request: web.Request) -> web.Response:
        payload = await request.json()
        timeout = float(payload.get("timeoutSeconds", 150)) + 25.0
        try:
            result = await self._send_command_as_leader(payload, timeout=timeout)
            return web.json_response(result)
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    async def _handle_win32_window(self, request: web.Request) -> web.Response:
        """Windows 屏幕外幕后唤醒/还原接口：让最小化 Chrome 在屏幕外 0 弹屏完成发送按钮点击。"""
        try:
            data = await request.json()
        except Exception:
            data = {}
        action = str(data.get("action") or "").strip().lower()
        if action == "wake_offscreen":
            title_hint = str(data.get("titleHint") or "")
            max_hold = float(data.get("maxHoldSeconds") or 12.0)
            res = await asyncio.to_thread(_win32_waker.wake_offscreen, title_hint, max_hold)
            return web.json_response(res)
        if action == "restore":
            token = str(data.get("token") or "")
            res = await asyncio.to_thread(_win32_waker.restore, token)
            return web.json_response(res)
        return web.json_response({"ok": False, "error": f"unsupported action: {action}"}, status=400)

    async def _dispatch_ws(self, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
        if not self.extension_connected:
            raise RuntimeError(
                "Chrome 扩展未连接本地 Bridge (ws://%s:%d/ws)。请确认：\n"
                "1. 已在 chrome://extensions/ 加载 gemini_web_image/chrome_extension 扩展；\n"
                "2. Chrome 浏览器已打开且点击扩展图标显示「已连接」。"
                % (self.host, self.port)
            )
        req_id = str(uuid.uuid4())
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self.pending[req_id] = fut
        message = {**payload, "requestId": req_id}
        try:
            await self.ws.send_json(message)  # type: ignore[union-attr]
            return await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError:
            self.pending.pop(req_id, None)
            raise RuntimeError(
                f"等待 Chrome 扩展执行超时（>{int(timeout)}s），请查看对应 Gemini 标签页状态。"
            )
        except Exception:
            self.pending.pop(req_id, None)
            raise

    async def _send_command_as_leader(
        self, payload: dict[str, Any], timeout: float
    ) -> dict[str, Any]:
        if payload.get("type") != "generate_image":
            return await self._dispatch_ws(payload, timeout=timeout)

        session_lock = self._get_session_lock(payload.get("sessionId"))
        if session_lock is not None:
            async with session_lock:
                async with self._concurrency_sem:
                    return await self._dispatch_ws(payload, timeout=timeout)
        async with self._concurrency_sem:
            return await self._dispatch_ws(payload, timeout=timeout)

    async def get_status(self) -> dict[str, Any]:
        if self.mode == "leader":
            return self._local_status()
        try:
            async with aiohttp.ClientSession() as session:
                async with session.get(
                    f"{self.base_url}/health", timeout=aiohttp.ClientTimeout(total=5)
                ) as resp:
                    data = await resp.json()
                    data["callerMode"] = "follower"
                    return data
        except Exception:
            logger.info("原有 Leader 不可达，尝试接管端口晋升为 Leader...")
            await self.start()
            return self._local_status()

    async def send_command(
        self, payload: dict[str, Any], timeout: float = 175.0
    ) -> dict[str, Any]:
        if self.mode == "leader":
            return await self._send_command_as_leader(payload, timeout=timeout)
        try:
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    f"{self.base_url}/api/command",
                    json=payload,
                    timeout=aiohttp.ClientTimeout(total=timeout + 20),
                ) as resp:
                    data = await resp.json()
                    if resp.status >= 400 and not data.get("ok"):
                        raise RuntimeError(data.get("error") or f"HTTP {resp.status}")
                    return data
        except aiohttp.ClientConnectorError:
            logger.info("Leader 连接失败，尝试晋升为 Leader 并等待扩展重连...")
            await self.start()
            if self.mode == "leader":
                for _ in range(12):
                    if self.extension_connected:
                        break
                    await asyncio.sleep(0.5)
                return await self._send_command_as_leader(payload, timeout=timeout)
            raise


bridge = GeminiBridge()


@asynccontextmanager
async def app_lifespan(_server: FastMCP):
    await bridge.start()
    try:
        yield
    finally:
        await bridge.stop()


mcp = FastMCP(
    "gemini-web-image",
    instructions=(
        "通过本地 Chrome 扩展驱动 gemini.google.com 网页版生成高分辨率图片（支持多图垫图参考与 1 对 1 会话绑定）。"
    ),
    lifespan=app_lifespan,
)


@mcp.tool()
async def gemini_web_status(include_all_sessions: bool = False) -> str:
    """
    检查本地 Bridge 与 Chrome 扩展连接状态及当前 Gemini 标签页情况。

    Args:
        include_all_sessions: 默认 False，仅返回当前打开着标签页的活跃会话及总数统计（避免大量历史会话撑爆上下文）；传 True 返回全部历史会话映射。
    """
    status = await bridge.get_status()
    if not include_all_sessions and isinstance(status, dict):
        ext = status.get("extensionInfo")
        if isinstance(ext, dict) and isinstance(ext.get("managedSessions"), list):
            all_sess = ext["managedSessions"]
            active_sess = [s for s in all_sess if isinstance(s, dict) and s.get("tabId") is not None]
            ext = dict(ext)
            ext["managedSessionTotalCount"] = len(all_sess)
            ext["managedSessions"] = active_sess
            status = dict(status)
            status["extensionInfo"] = ext
    return json.dumps(status, ensure_ascii=False, indent=2)


@mcp.tool()
async def gemini_web_probe_dom(session_id: str | None = None) -> str:
    """诊断 gemini.google.com 页面的输入框、发送按钮、遮罩弹窗与附件预览状态。"""
    payload: dict[str, Any] = {"type": "probe_dom"}
    if session_id:
        payload["sessionId"] = session_id.strip()
    result = await bridge.send_command(payload, timeout=20.0)
    return json.dumps(result, ensure_ascii=False, indent=2)


# 后台生图任务表：MCP 客户端约 180s 超时，生图任务在后台独立运行，完成后自动保存到 output_path
IMAGE_JOBS: dict[str, dict[str, Any]] = {}
TOOL_WAIT_BUDGET_SECONDS = float(os.environ.get("GEMINI_WEB_IMAGE_TOOL_BUDGET", "150"))


async def _run_and_save(
    payload: dict[str, Any], output_path: str, effective_session_id: str, timeout_seconds: int
) -> str:
    result = await bridge.send_command(payload, timeout=float(timeout_seconds) + 25.0)
    if not result.get("ok"):
        err = result.get("error") or "未知错误"
        detail: dict[str, Any] = {"ok": False, "error": err}
        if result.get("responseText"):
            detail["geminiReplyText"] = result["responseText"]
        if result.get("tabId"):
            detail["tabId"] = result["tabId"]
        if result.get("tabClosed") is not None:
            detail["tabClosed"] = bool(result["tabClosed"])
        if result.get("uploadRateLimited"):
            detail["uploadRateLimited"] = True
        if result.get("uploadHttpStatus") is not None:
            detail["uploadHttpStatus"] = result["uploadHttpStatus"]
        if result.get("debug"):
            detail["debug"] = result["debug"]
        dbg = result.get("debug") if isinstance(result.get("debug"), dict) else {}
        logger.warning(
            "生图失败 [session=%s tab=%s]: %s | url=%s sendBtn=%s hit=%s previews=%s uploading=%s backdrop=%s snackbar=%s",
            effective_session_id,
            result.get("tabId"),
            err,
            dbg.get("url"),
            dbg.get("foundSendButton"),
            dbg.get("sendButtonHitTest"),
            dbg.get("attachmentPreviewCount"),
            dbg.get("isAttachmentUploading"),
            dbg.get("hasOverlayBackdrop"),
            dbg.get("snackbarTexts"),
        )
        return json.dumps(detail, ensure_ascii=False, indent=2)

    images = result.get("images") or []
    if not images:
        return json.dumps(
            {
                "ok": False,
                "error": "扩展返回成功但未包含图片数据",
                "geminiReplyText": result.get("responseText"),
            },
            ensure_ascii=False,
            indent=2,
        )

    decoded_items: list[tuple[bytes, str, tuple[int, int] | None, dict[str, Any]]] = []
    for item in images:
        b64 = item.get("base64", "")
        if "," in b64 and b64.startswith("data:"):
            b64 = b64.split(",", 1)[1]
        raw = base64.b64decode(b64)
        ext, dims = _detect_image_info(raw)
        decoded_items.append((raw, ext, dims, item))

    target_paths = _resolve_output_targets(
        output_path, len(decoded_items), [x[1] for x in decoded_items]
    )

    saved: list[dict[str, Any]] = []
    for (raw, ext, dims, meta), save_path in zip(decoded_items, target_paths):
        final_bytes = raw
        final_ext = ext
        final_dims = list(dims) if dims else [meta.get("width"), meta.get("height")]
        has_alpha = None
        target_ext = save_path.suffix.lower()

        if PILImage is not None:
            try:
                with PILImage.open(BytesIO(raw)) as im:
                    final_dims = [im.width, im.height]
                    has_alpha = "A" in im.getbands()
                    ext_to_fmt = {
                        ".png": "PNG",
                        ".webp": "WEBP",
                        ".jpg": "JPEG",
                        ".jpeg": "JPEG",
                        ".gif": "GIF",
                    }
                    desired_fmt = ext_to_fmt.get(target_ext)
                    actual_fmt = (im.format or "").upper()
                    if desired_fmt and actual_fmt != desired_fmt:
                        buf = BytesIO()
                        out_im = im.convert("RGB") if desired_fmt == "JPEG" else im
                        save_kwargs: dict[str, Any] = {}
                        if desired_fmt == "WEBP":
                            save_kwargs["lossless"] = True
                        elif desired_fmt == "JPEG":
                            save_kwargs["quality"] = 95
                        out_im.save(buf, format=desired_fmt, **save_kwargs)
                        final_bytes = buf.getvalue()
                        final_ext = target_ext
            except Exception as conv_exc:
                logger.warning("Pillow 无损封装失败，按原始字节写入: %s", conv_exc)

        save_path.write_bytes(final_bytes)
        saved.append(
            {
                "path": str(save_path),
                "bytes": len(final_bytes),
                "detectedFormat": ext.lstrip("."),
                "savedFormat": final_ext.lstrip("."),
                "pixelSize": final_dims,
                "hasAlpha": has_alpha,
                "upgradedFullRes": bool(meta.get("upgradedFullRes")),
                "sourceUrl": meta.get("sourceUrl"),
            }
        )
        logger.info("已保存生成图片: %s (%d bytes)", save_path, len(final_bytes))

    summary = {
        "ok": True,
        "count": len(saved),
        "savedFiles": saved,
        "sessionId": effective_session_id,
        "tabId": result.get("tabId"),
        "tabClosed": bool(result.get("tabClosed")),
        "uploadMethod": result.get("uploadMethod"),
        "geminiReplyText": result.get("responseText") or "",
        "elapsedSeconds": result.get("elapsedSeconds"),
    }
    return json.dumps(summary, ensure_ascii=False, indent=2)


async def _image_job_runner(job_id: str, payload: dict[str, Any], output_path: str, sid: str, tsec: int) -> None:
    job = IMAGE_JOBS[job_id]
    try:
        job["result"] = await _run_and_save(payload, output_path, sid, tsec)
    except Exception as exc:
        job["result"] = json.dumps({"ok": False, "error": f"后台生图任务异常: {exc}"}, ensure_ascii=False, indent=2)
    finally:
        job["done"] = True
        job["finishedAt"] = time.time()
        logger.info("后台生图任务结束: %s", job_id)


@mcp.tool()
async def gemini_web_generate_image(
    prompt: str,
    output_path: str,
    reference_images: list[str] | None = None,
    new_chat: bool = False,
    use_image_tool: bool = True,
    timeout_seconds: int = 120,
    session_id: str | None = None,
    keep_tab: bool = False,
) -> str:
    """
    通过真实 Chrome 浏览器中的独立 gemini.google.com 标签页生成图片并保存高分辨率原图到本地。

    Args:
        prompt: 生图提示词（中英文皆可，需要透明底素材时可明确要求原生透明背景）。
        output_path: 输出本地路径（文件路径如 /out/char.png 或目录路径；多图时自动追加 _2/_3 后缀）。
        reference_images: 可选，本地参考图片文件路径列表，用于图生图/垫图/锁定画风。
        new_chat: 是否强制清空该会话重开新对话（默认 False：同一 session_id 始终复用 Gemini 中唯一的专属对话，不重复新建对话）。
        use_image_tool: 是否自动尝试开启 Gemini 网页版的「制作图片 / Create image」工具模式（默认 True）。
        timeout_seconds: 生图等待超时秒数（默认 120 秒；若检测到文本拒绝或发送失败会提前返回）。
        session_id: 可选，传入当前会话 ID 实现 1 对 1 专属 Gemini 对话固定绑定。
        keep_tab: 仅在无 session_id 的一次性临时标签页模式下生效，默认 False。
    """
    if not prompt or not prompt.strip():
        raise ValueError("prompt 不能为空")
    if not output_path or not output_path.strip():
        raise ValueError("output_path 不能为空")

    refs = _load_reference_images(reference_images)
    timeout_seconds = max(30, min(int(timeout_seconds), 300))

    effective_session_id = (
        session_id.strip() if session_id and session_id.strip() else _derive_project_session_id(output_path)
    )

    payload = {
        "type": "generate_image",
        "prompt": prompt.strip(),
        "referenceImages": refs,
        "newChat": bool(new_chat),
        "useImageTool": bool(use_image_tool),
        "timeoutSeconds": timeout_seconds,
        "sessionId": effective_session_id,
        "keepTab": bool(keep_tab),
    }

    job_id = f"job_{uuid.uuid4().hex[:10]}"
    IMAGE_JOBS[job_id] = {
        "done": False,
        "result": None,
        "outputPath": output_path,
        "sessionId": effective_session_id,
        "createdAt": time.time(),
    }
    task = asyncio.create_task(
        _image_job_runner(job_id, payload, output_path, effective_session_id, timeout_seconds)
    )
    IMAGE_JOBS[job_id]["task"] = task
    try:
        await asyncio.wait_for(asyncio.shield(task), timeout=TOOL_WAIT_BUDGET_SECONDS)
    except asyncio.TimeoutError:
        return json.dumps(
            {
                "ok": False,
                "pending": True,
                "jobId": job_id,
                "outputPath": output_path,
                "message": (
                    "Gemini 仍在生成中（为避免 MCP 180s 超时先行返回）。图片完成后会自动保存到 outputPath；"
                    "请等待 30~60 秒后调用 gemini_web_get_result(job_id) 获取结果，切勿立即改走 Flow 重复生成。"
                ),
            },
            ensure_ascii=False,
            indent=2,
        )
    except asyncio.CancelledError:
        # 客户端取消调用时，后台任务继续运行并自动落盘
        raise
    return IMAGE_JOBS[job_id]["result"]


@mcp.tool()
async def gemini_web_get_result(job_id: str, wait_seconds: int = 60) -> str:
    """
    获取 gemini_web_generate_image 返回 pending 的后台生图任务结果（最多等待 wait_seconds 秒，上限 150）。
    """
    job = IMAGE_JOBS.get((job_id or "").strip())
    if not job:
        return json.dumps({"ok": False, "error": f"未找到任务 {job_id}（可能 MCP 进程已重启），请检查 outputPath 是否已生成文件"}, ensure_ascii=False, indent=2)
    if not job["done"]:
        try:
            await asyncio.wait_for(asyncio.shield(job["task"]), timeout=max(1, min(int(wait_seconds), 150)))
        except asyncio.TimeoutError:
            return json.dumps(
                {"ok": False, "pending": True, "jobId": job_id, "outputPath": job["outputPath"],
                 "elapsedSeconds": round(time.time() - job["createdAt"], 1), "message": "仍在生成中，请稍后再次调用 gemini_web_get_result"},
                ensure_ascii=False,
                indent=2,
            )
    return job["result"]


if __name__ == "__main__":
    mcp.run(transport="stdio")
