"""plan-20261213-5 → plan-20261213-collab-v2：协作会话、轮次、多账号库与多 Agent 角色模型。"""

from sqlalchemy import JSON, BigInteger, Boolean, ForeignKey, Index, Integer, LargeBinary, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.persistence.database import Base


class Room(Base):
    __tablename__ = "collaboration_rooms"
    # plan-20261213-5：客户端按会话保留草稿，删除项目后不得复用旧 ID。
    __table_args__ = {"sqlite_autoincrement": True}
    id: Mapped[int] = mapped_column(BigInteger().with_variant(Integer, "sqlite"), primary_key=True)
    project_id: Mapped[int] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    title: Mapped[str] = mapped_column(String(120))
    members: Mapped[list] = mapped_column(JSON)
    contexts: Mapped[dict] = mapped_column(JSON, default=dict)
    updated: Mapped[int] = mapped_column(BigInteger)
    archived: Mapped[bool] = mapped_column(default=False)
    # plan-20261213-collab-overhaul → plan-20261213-collab-v2：置顶、默认协作模式与角色分工映射。
    pinned: Mapped[bool] = mapped_column(default=False)
    default_mode: Mapped[str] = mapped_column(String(24), default="relay")
    roles_config: Mapped[dict | None] = mapped_column(JSON, nullable=True)


class Round(Base):
    __tablename__ = "collaboration_rounds"
    __table_args__ = (Index("idx_collaboration_history", "room_id", "id"),)
    id: Mapped[int] = mapped_column(BigInteger().with_variant(Integer, "sqlite"), primary_key=True)
    room_id: Mapped[int] = mapped_column(ForeignKey("collaboration_rooms.id", ondelete="CASCADE"))
    prompt: Mapped[str] = mapped_column(Text)
    jobs: Mapped[list] = mapped_column(JSON)
    started: Mapped[int] = mapped_column(BigInteger)
    running: Mapped[bool] = mapped_column(default=True)
    # plan-20261213-collab-overhaul → plan-20261213-collab-v2：记录执行模式与规划编排步骤。
    mode: Mapped[str] = mapped_column(String(24), default="relay")
    # plan-20261213-composer-resources：仅保留公开芯片，不持久化外部配置或技能正文。
    resources: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    plan: Mapped[dict | None] = mapped_column(JSON, nullable=True)


class CollaborationAccount(Base):
    """plan-20261213-collab-v2：Codex / Antigravity 多账号凭据库与额度缓存（敏感凭据仅存本机隔离目录）。"""

    __tablename__ = "collaboration_accounts"
    __table_args__ = (
        Index("idx_collab_accounts_provider", "provider"),
        {"sqlite_autoincrement": True},
    )
    id: Mapped[int] = mapped_column(BigInteger().with_variant(Integer, "sqlite"), primary_key=True)
    provider: Mapped[str] = mapped_column(String(24))
    account_uid: Mapped[str] = mapped_column(String(180))
    label: Mapped[str] = mapped_column(String(120), default="")
    email: Mapped[str] = mapped_column(String(200), default="")
    plan_type: Mapped[str] = mapped_column(String(60), default="")
    profile_dir: Mapped[str] = mapped_column(String(120))
    is_active: Mapped[bool] = mapped_column(Boolean, default=False)
    quota: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    quota_updated_at: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    created_at: Mapped[int] = mapped_column(BigInteger, default=0)
    updated_at: Mapped[int] = mapped_column(BigInteger, default=0)


class CollaborationAccountSecret(Base):
    """Authenticated encrypted Antigravity credentials; never included in account DTOs."""

    __tablename__ = "collaboration_account_secrets"
    account_id: Mapped[int] = mapped_column(
        ForeignKey("collaboration_accounts.id", ondelete="CASCADE"), primary_key=True,
    )
    ciphertext: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)


class CollaborationRole(Base):
    """plan-20261213-collab-v2：协作模式角色注册表（内置预置 + 用户自定义角色）。"""

    __tablename__ = "collaboration_roles"
    __table_args__ = {"sqlite_autoincrement": True}
    id: Mapped[int] = mapped_column(BigInteger().with_variant(Integer, "sqlite"), primary_key=True)
    key: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(60))
    description: Mapped[str] = mapped_column(String(240), default="")
    responsibilities: Mapped[str] = mapped_column(Text, default="")
    system_prompt: Mapped[str] = mapped_column(Text, default="")
    color: Mapped[str] = mapped_column(String(24), default="neutral")
    can_plan: Mapped[bool] = mapped_column(Boolean, default=False)
    is_builtin: Mapped[bool] = mapped_column(Boolean, default=False)
    sort_order: Mapped[int] = mapped_column(Integer, default=100)
    created_at: Mapped[int] = mapped_column(BigInteger, default=0)
    updated_at: Mapped[int] = mapped_column(BigInteger, default=0)
