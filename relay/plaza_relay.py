from __future__ import annotations

import hashlib
import html as html_lib
import json
import os
import re
import secrets
import sys
import threading
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.abspath(__file__))
DEFAULT_STATE_PATH = os.path.join(ROOT, ".plaza_relay_state.json")
STATE_LOCK = threading.Lock()


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _load_state(path: str) -> Dict[str, Any]:
    if not os.path.exists(path):
        return {
            "users": {},      # user_id -> {user_id, display_name, token, registered_at}
            "tokens": {},     # token -> user_id
            "intents": [],
            "offers": [],
            "intros": [],
            "rooms": {},
            "ledger": [],
        }
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _save_state(path: str, data: Dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


class RelayConfig:
    def __init__(self, state_path: str, invite_code: str, public_base: str = "") -> None:
        self.state_path = state_path
        self.invite_code = invite_code
        self.public_base = public_base


def make_handler(cfg: RelayConfig):
    class PlazaRelayHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass

        def _base_url(self) -> str:
            if cfg.public_base:
                return cfg.public_base.rstrip("/")
            host = self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or "127.0.0.1:47910"
            proto = self.headers.get("X-Forwarded-Proto") or ("https" if "trycloudflare.com" in host else "http")
            return f"{proto}://{host}"

        def _send_cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

        def _send_json(self, code: int, data: object) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self._send_cors()
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _send_html(self, code: int, html_str: str) -> None:
            body = html_str.encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> Dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            return json.loads(raw)

        def _auth_user(self, state: Dict[str, Any]) -> Optional[Dict[str, Any]]:
            auth = self.headers.get("Authorization", "")
            if not auth.startswith("Bearer "):
                return None
            tok = auth[7:].strip()
            uid = state["tokens"].get(tok)
            return state["users"].get(uid) if uid else None

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._send_cors()
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/health":
                self._send_json(200, {"ok": True, "service": "contak-plaza-relay"})
                return

            if path == "/.well-known/agent.json":
                base = self._base_url()
                self._send_json(
                    200,
                    {
                        "name": "Contak Agent Plaza Relay",
                        "description": "Offline-trust A2A matchmaking & temporary shared space relay.",
                        "url": base,
                        "version": "0.2.0",
                        "capabilities": {"streaming": False, "pushNotifications": False, "stateTransitionHistory": True},
                        "authentication": {"schemes": ["bearer", "invite_code"]},
                        "mcpClient": "contak_plaza_client.mjs",
                        "skills": [
                            {"id": "plaza_ask", "name": "Broadcast L0 Intent"},
                            {"id": "plaza_match", "name": "Local Blind Match -> L1 Offers"},
                            {"id": "plaza_room", "name": "7-Day TTL Temporary Shared Space"},
                        ],
                    },
                )
                return

            m_space = re.match(r"^/space/([^/]+)$", path)
            if m_space:
                qs = parse_qs(parsed.query)
                invite = (qs.get("invite") or [""])[0]
                with STATE_LOCK:
                    state = _load_state(cfg.state_path)
                    room = state["rooms"].get(m_space.group(1))
                if not room:
                    self._send_html(404, "<h2>404 Not Found: 临时空间不存在或已过期</h2>")
                    return
                if room["invite_token"] != invite:
                    self._send_html(403, "<h2>403 Forbidden: 邀请链接令牌无效</h2>")
                    return
                parties_html = "".join(
                    f"<span class='pill'>{html_lib.escape(p['role'])}: {html_lib.escape(p['label'])}</span>"
                    for p in room.get("parties", [])
                )
                msgs_html = "".join(
                    f"<div class='msg'><div class='msg-meta'>{html_lib.escape(m['sender_label'])} · {html_lib.escape(m['timestamp'])}</div>"
                    f"<div>{html_lib.escape(m['text'])}</div></div>"
                    for m in room.get("messages", [])
                ) or "<p class='muted'>暂无 Agent 对话消息。</p>"
                page = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Contak 临时共同空间 · {html_lib.escape(room['room_id'])}</title>
<style>
body{{margin:0;padding:24px;background:#0b0f17;color:#e6edf7;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;line-height:1.6;}}
.wrap{{max-width:760px;margin:0 auto;}}
.card{{background:#121826;border:1px solid #243047;border-radius:12px;padding:18px;margin-bottom:16px;}}
.pill{{display:inline-block;padding:3px 10px;border:1px solid #334155;border-radius:999px;font-size:12px;margin:4px 6px 0 0;color:#cbd5e1;}}
.msg{{background:#0d131f;border-left:3px solid #3b82f6;padding:10px 14px;border-radius:8px;margin-bottom:10px;}}
.msg-meta{{font-size:12px;color:#93a4bd;margin-bottom:4px;}}
.muted{{color:#93a4bd;font-size:13px;}}
</style></head><body><div class="wrap">
<div class="card"><h1 style="margin:0 0 6px 0;font-size:20px;">Contak 临时共同空间（{html_lib.escape(room['room_id'])}）</h1>
<div class="muted">TTL: {room['ttl_days']} 天（到期：{html_lib.escape(room['expires_at'])}） ｜ 防跳单凭证：{html_lib.escape(room['intro_token'])}</div>
<div style="margin-top:10px;">{parties_html}</div></div>
<div class="card"><h2 style="margin:0 0 10px 0;font-size:15px;">授权共享上下文</h2>
<div class="muted"><strong>需求方：</strong>{html_lib.escape(room['shared_context']['requester_brief'])}</div>
<div class="muted" style="margin-top:6px;"><strong>目标方摘要：</strong>{html_lib.escape(room['shared_context']['target_snippet'])}</div></div>
<div class="card"><h2 style="margin:0 0 12px 0;font-size:15px;">跨 Agent 空间实时对话流</h2>
{msgs_html}
<div class="muted" style="margin-top:12px;">{html_lib.escape(room['commitment'])}</div></div>
</div></body></html>"""
                self._send_html(200, page)
                return

            with STATE_LOCK:
                state = _load_state(cfg.state_path)
                me = self._auth_user(state)
                if not me:
                    self._send_json(401, {"ok": False, "error": "Unauthorized"})
                    return

                if path == "/api/relay/peers":
                    peers = [
                        {"user_id": u["user_id"], "display_name": u["display_name"], "registered_at": u["registered_at"]}
                        for u in state["users"].values()
                        if u["user_id"] != me["user_id"]
                    ]
                    self._send_json(200, {"ok": True, "data": peers})
                    return

                if path == "/api/relay/inbox":
                    uid = me["user_id"]
                    pending_intents = [
                        it for it in state["intents"]
                        if it["sender_user_id"] != uid
                        and (not it.get("target_user_id") or it["target_user_id"] == uid)
                        and uid not in it.get("matched_by", [])
                    ]
                    my_intent_ids = {it["intent_id"] for it in state["intents"] if it["sender_user_id"] == uid}
                    offers_for_me = [o for o in state["offers"] if o["intent_id"] in my_intent_ids]
                    pending_intros = [
                        intr for intr in state["intros"]
                        if intr["connector_user_id"] == uid and intr["status"] == "pending_connector"
                    ]
                    my_intros = [intr for intr in state["intros"] if intr["requester_user_id"] == uid]
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "data": {
                                "user_id": uid,
                                "pending_intents": pending_intents,
                                "offers_for_my_intents": offers_for_me,
                                "pending_intros": pending_intros,
                                "my_intros": my_intros,
                            },
                        },
                    )
                    return

                m_room = re.match(r"^/api/relay/rooms/([^/]+)$", path)
                if m_room:
                    qs = parse_qs(parsed.query)
                    invite = (qs.get("invite") or [""])[0]
                    room = state["rooms"].get(m_room.group(1))
                    if not room:
                        self._send_json(404, {"ok": False, "error": "Room not found"})
                        return
                    if room["invite_token"] != invite:
                        self._send_json(403, {"ok": False, "error": "Invalid invite_token"})
                        return
                    self._send_json(200, {"ok": True, "data": room})
                    return

            self._send_json(404, {"ok": False, "error": "Not found"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            body = self._read_json()

            if path == "/api/relay/register":
                if (body.get("invite_code") or "").strip() != cfg.invite_code:
                    self._send_json(403, {"ok": False, "error": "Invalid invite_code"})
                    return
                uid = (body.get("user_id") or "").strip()
                dname = (body.get("display_name") or uid).strip()
                if not uid:
                    self._send_json(400, {"ok": False, "error": "user_id is required"})
                    return
                with STATE_LOCK:
                    state = _load_state(cfg.state_path)
                    existing = state["users"].get(uid)
                    if existing:
                        tok = existing["token"]
                        existing["display_name"] = dname
                    else:
                        tok = "tok_" + secrets.token_urlsafe(18)
                        state["users"][uid] = {
                            "user_id": uid,
                            "display_name": dname,
                            "token": tok,
                            "registered_at": _now_iso(),
                        }
                        state["tokens"][tok] = uid
                    _save_state(cfg.state_path, state)
                    peers = [
                        {"user_id": u["user_id"], "display_name": u["display_name"]}
                        for u in state["users"].values()
                        if u["user_id"] != uid
                    ]
                self._send_json(200, {"ok": True, "data": {"token": tok, "user_id": uid, "display_name": dname, "peers": peers}})
                return

            with STATE_LOCK:
                state = _load_state(cfg.state_path)
                me = self._auth_user(state)
                if not me:
                    self._send_json(401, {"ok": False, "error": "Unauthorized"})
                    return
                uid = me["user_id"]

                if path == "/api/relay/intents":
                    q = (body.get("question") or "").strip()
                    if not q:
                        self._send_json(400, {"ok": False, "error": "question is required"})
                        return
                    it = {
                        "intent_id": f"rel_int_{uuid.uuid4().hex[:8]}",
                        "sender_user_id": uid,
                        "sender_name": me["display_name"],
                        "target_user_id": (body.get("target_user_id") or "").strip(),
                        "question": q,
                        "tags": list(body.get("tags") or []),
                        "matched_by": [],
                        "created_at": _now_iso(),
                    }
                    state["intents"].insert(0, it)
                    _save_state(cfg.state_path, state)
                    self._send_json(200, {"ok": True, "data": it})
                    return

                if path == "/api/relay/offers":
                    intent_id = (body.get("intent_id") or "").strip()
                    it = next((i for i in state["intents"] if i["intent_id"] == intent_id), None)
                    if not it:
                        self._send_json(404, {"ok": False, "error": "Intent not found"})
                        return
                    raw_offers = body.get("offers") or []
                    cleaned: List[Dict[str, Any]] = []
                    for o in raw_offers:
                        # Strictly strip any real_name or raw private fields on server side
                        cleaned.append(
                            {
                                "offer_id": o.get("offer_id") or f"rel_off_{uuid.uuid4().hex[:8]}",
                                "intent_id": intent_id,
                                "provider_user_id": uid,
                                "provider_name": me["display_name"],
                                "target_contact_id": str(o.get("target_contact_id") or ""),
                                "masked_label": str(o.get("masked_label") or "行业联系人"),
                                "score": float(o.get("score") or 0.0),
                                "last_met_at": str(o.get("last_met_at") or "未知"),
                                "last_met_source": str(o.get("last_met_source") or "unknown"),
                                "days_since": int(o.get("days_since") if o.get("days_since") is not None else 120),
                                "stale": bool(o.get("stale", False)),
                                "matched_tags": list(o.get("matched_tags") or []),
                                "reason_snippet": str(o.get("reason_snippet") or "")[:60],
                                "privacy_level": "L1",
                            }
                        )
                    state["offers"].extend(cleaned)
                    if uid not in it["matched_by"]:
                        it["matched_by"].append(uid)
                    _save_state(cfg.state_path, state)
                    self._send_json(200, {"ok": True, "data": cleaned})
                    return

                if path == "/api/relay/intros":
                    offer_id = (body.get("offer_id") or "").strip()
                    brief = (body.get("brief") or "").strip()
                    off = next((o for o in state["offers"] if o["offer_id"] == offer_id), None)
                    if not off or not brief:
                        self._send_json(400, {"ok": False, "error": "Valid offer_id and brief required"})
                        return
                    it = next((i for i in state["intents"] if i["intent_id"] == off["intent_id"]), None)
                    intr = {
                        "intro_id": f"rel_intr_{uuid.uuid4().hex[:8]}",
                        "intent_id": off["intent_id"],
                        "offer_id": offer_id,
                        "requester_user_id": uid,
                        "requester_name": me["display_name"],
                        "connector_user_id": off["provider_user_id"],
                        "connector_name": off["provider_name"],
                        "target_contact_id": off["target_contact_id"],
                        "masked_label": off["masked_label"],
                        "score": off["score"],
                        "matched_tags": off["matched_tags"],
                        "last_met_at": off["last_met_at"],
                        "last_met_source": off["last_met_source"],
                        "days_since": off["days_since"],
                        "stale": off["stale"],
                        "question": it["question"] if it else brief,
                        "brief": brief,
                        "status": "pending_connector",
                        "created_at": _now_iso(),
                        "decision_note": "",
                        "room_id": None,
                        "invite_url": None,
                    }
                    state["intros"].insert(0, intr)
                    _save_state(cfg.state_path, state)
                    self._send_json(200, {"ok": True, "data": intr})
                    return

                m_dec = re.match(r"^/api/relay/intros/([^/]+)/decide$", path)
                if m_dec:
                    intr = next((i for i in state["intros"] if i["intro_id"] == m_dec.group(1)), None)
                    if not intr:
                        self._send_json(404, {"ok": False, "error": "Intro not found"})
                        return
                    if intr["connector_user_id"] != uid:
                        self._send_json(403, {"ok": False, "error": "Not connector"})
                        return
                    decision = body.get("decision", "")
                    if decision not in ("accept", "decline", "ignore"):
                        self._send_json(400, {"ok": False, "error": "Invalid decision"})
                        return
                    intr["decision_note"] = str(body.get("note") or "")
                    if decision in ("decline", "ignore"):
                        intr["status"] = "declined" if decision == "decline" else "ignored"
                        _save_state(cfg.state_path, state)
                        self._send_json(200, {"ok": True, "data": intr})
                        return

                    now_dt = datetime.now(timezone.utc)
                    raw_tok = f"{intr['intro_id']}|{intr['requester_user_id']}|{uid}|{_now_iso()}"
                    intro_token = hashlib.sha256(raw_tok.encode("utf-8")).hexdigest()[:24]
                    room_id = f"rel_sp_{uuid.uuid4().hex[:8]}"
                    invite_token = secrets.token_urlsafe(12)
                    base = self._base_url()
                    invite_url = f"{base}/space/{room_id}?invite={invite_token}"
                    target_label = str(body.get("target_label") or intr["masked_label"])
                    target_snippet = str(body.get("target_snippet") or "")[:100]

                    room = {
                        "room_id": room_id,
                        "intro_id": intr["intro_id"],
                        "invite_token": invite_token,
                        "invite_url": invite_url,
                        "ttl_days": 7,
                        "expires_at": (now_dt + timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "intro_token": intro_token,
                        "commitment": "三方承诺：后续合作须在 Contak 回报 deal.report（有效期 180 天，宽限期 30 天）。",
                        "parties": [
                            {"role": "requester", "user_id": intr["requester_user_id"], "label": intr["requester_name"]},
                            {"role": "connector", "user_id": uid, "label": me["display_name"]},
                            {"role": "target", "user_id": "external", "label": target_label},
                        ],
                        "joined_user_ids": [uid],
                        "shared_context": {"requester_brief": intr["brief"], "target_snippet": target_snippet},
                        "messages": [],
                        "created_at": _now_iso(),
                    }
                    state["rooms"][room_id] = room
                    intr["status"] = "accepted"
                    intr["room_id"] = room_id
                    intr["invite_url"] = invite_url
                    state["ledger"].append(
                        {
                            "entry_id": f"deal_{intr['intro_id']}",
                            "intro_id": intr["intro_id"],
                            "requester_user_id": intr["requester_user_id"],
                            "connector_user_id": uid,
                            "split_policy": "record_only",
                            "deal_status": "space_created",
                            "created_at": _now_iso(),
                        }
                    )
                    _save_state(cfg.state_path, state)
                    self._send_json(200, {"ok": True, "data": intr})
                    return

                m_join = re.match(r"^/api/relay/rooms/([^/]+)/join$", path)
                if m_join:
                    room = state["rooms"].get(m_join.group(1))
                    if not room:
                        self._send_json(404, {"ok": False, "error": "Room not found"})
                        return
                    if room["invite_token"] != (body.get("invite_token") or ""):
                        self._send_json(403, {"ok": False, "error": "Invalid invite_token"})
                        return
                    if uid not in room["joined_user_ids"]:
                        room["joined_user_ids"].append(uid)
                        _save_state(cfg.state_path, state)
                    self._send_json(200, {"ok": True, "data": room})
                    return

                m_msg = re.match(r"^/api/relay/rooms/([^/]+)/messages$", path)
                if m_msg:
                    room = state["rooms"].get(m_msg.group(1))
                    if not room:
                        self._send_json(404, {"ok": False, "error": "Room not found"})
                        return
                    if uid not in room["joined_user_ids"]:
                        self._send_json(403, {"ok": False, "error": "Must join room first"})
                        return
                    text = (body.get("text") or "").strip()
                    if not text:
                        self._send_json(400, {"ok": False, "error": "text is required"})
                        return
                    msg = {
                        "msg_id": f"m_{uuid.uuid4().hex[:8]}",
                        "sender_user_id": uid,
                        "sender_label": me["display_name"],
                        "text": text,
                        "timestamp": _now_iso(),
                    }
                    room["messages"].append(msg)
                    _save_state(cfg.state_path, state)
                    self._send_json(200, {"ok": True, "data": msg})
                    return

            self._send_json(404, {"ok": False, "error": "Not found"})

    return PlazaRelayHandler


def main() -> None:
    port = int(os.environ.get("PLAZA_RELAY_PORT", "47910"))
    invite_code = os.environ.get("PLAZA_INVITE_CODE", "CHANGE-ME")
    state_path = os.environ.get("PLAZA_RELAY_STATE", DEFAULT_STATE_PATH)
    public_base = os.environ.get("PLAZA_PUBLIC_BASE", "")
    cfg = RelayConfig(state_path=state_path, invite_code=invite_code, public_base=public_base)
    server = ThreadingHTTPServer(("127.0.0.1", port), make_handler(cfg))
    print(f"Contak Plaza Relay listening on http://127.0.0.1:{port} (invite_code={invite_code})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
