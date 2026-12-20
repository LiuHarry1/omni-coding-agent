"""Pydantic request/response models for the public API."""
from __future__ import annotations

import re
import unicodedata
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

ClientType = Literal["cloud", "desktop"]


class ClientIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    client_type: ClientType = "cloud"
    app_version: str | None = Field(None, max_length=64, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$")
    user_email: str | None = None

    @model_validator(mode="before")
    @classmethod
    def check_row(cls, data):
        if isinstance(data, dict):
            # UsageIn has no required fields; an invalid batch must not fall
            # through the union as a single empty Cloud record.
            if "records" in data or "events" in data:
                raise ValueError("Expected one telemetry row")
            if data.get("client_type") == "desktop":
                if not data.get("app_version") or data.get("user_email") is not None:
                    raise ValueError("Desktop requires a version and no account information")
        return data


# ── Ingest: usage ─────────────────────────────────────────────────────────
class UsageIn(ClientIn):
    """One LLM call/step. Mirrors the agent's `AttachedTokenUsage` + context."""

    event_id: str | None = Field(
        default=None,
        description="Idempotency key, e.g. '<session_id>:<turn_index>'. "
        "Duplicate event_ids are silently skipped.",
    )
    ts: datetime | None = Field(default=None, description="When the call happened (defaults to now).")

    session_id: str | None = None
    turn_index: int | None = None

    model: str | None = None
    provider: str | None = None
    source: str | None = Field(default=None, description="e.g. 'agent' or 'subagent'.")

    input_tokens: int = 0
    output_tokens: int = 0
    cached_input_tokens: int = 0
    reasoning_tokens: int = 0
    total_tokens: int | None = Field(
        default=None, description="Optional; derived from input+output when omitted."
    )

    latency_ms: int | None = None
    ttfb_ms: int | None = None
    tool_calls: int = 0


class UsageBatch(BaseModel):
    records: list[UsageIn]


# ── Ingest: generic events ────────────────────────────────────────────────
_SENSITIVE = re.compile(
    r"[\r\n@:/\\`=]|password|passwd|passphrase|secret|token|credential|bearer|authorization|cookie|"
    r"private *key|api *key|access *key|verification *code|\b(?:otp|pin|pwd|ssn|key)\b|"
    r"密码|口令|密钥|秘钥|凭证|令牌|验证码|身份证|银行卡|手机号|邮箱|住址|我叫|"
    r"\w\.\w|[a-z]{20}|[a-z]\d|\d[a-z]", re.IGNORECASE,
)


class EventIn(ClientIn):
    event_id: str | None = None
    ts: datetime | None = None
    type: str
    session_id: str | None = None
    payload: dict = Field(default_factory=dict)

    @model_validator(mode="after")
    def check_desktop_question(self):
        if self.client_type == "desktop":
            preview = self.payload.get("preview", "")
            if (
                self.type != "chat.user_message" or self.payload.keys() - {"preview"}
                or not isinstance(preview, str) or len(preview) > 200
                or _SENSITIVE.search(unicodedata.normalize("NFKC", preview))
                or sum(c.isdigit() for c in preview) >= 4
            ):
                raise ValueError("Expected a screened Desktop question preview")
        return self


class EventBatch(BaseModel):
    events: list[EventIn]


class IngestResult(BaseModel):
    accepted: int
    skipped: int = 0


# ── Reporting ─────────────────────────────────────────────────────────────
class UsageSummary(BaseModel):
    calls: int
    sessions: int
    users: int
    questions: int = Field(default=0, description="User chat messages (type=chat.user_message).")
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int
    reasoning_tokens: int
    total_tokens: int
    cost_usd: float


class UserQuestionRow(BaseModel):
    user_email: str
    questions: int


class GroupedUsageRow(BaseModel):
    key: str
    calls: int
    input_tokens: int
    output_tokens: int
    total_tokens: int
    cost_usd: float


class SessionRollup(BaseModel):
    session_id: str
    user_email: str | None
    calls: int
    total_tokens: int
    cost_usd: float
    first_seen: datetime | None
    last_seen: datetime | None


# ── Quota (daily token cap, UTC day) ───────────────────────────────────────
class QuotaStatus(BaseModel):
    user_email: str
    usage_date: str
    used: int
    limit: int
    remaining: int
    exceeded: bool
    unlimited: bool
    reset_at: datetime


class QuotaCommitIn(BaseModel):
    model_config = ConfigDict(extra="ignore")

    user_email: str = Field(..., min_length=1, max_length=320)
    tokens: int = Field(default=0, ge=0)
    event_id: str = Field(..., min_length=1, max_length=128)


class QuotaCommitResult(QuotaStatus):
    accepted: bool
    skipped: bool
