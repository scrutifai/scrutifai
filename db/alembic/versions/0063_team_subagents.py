"""teams.subagents: whether each Claude Code member of the team may start subagents of its own

Set by the owner in the set-up (api/teams.py `set_subagents`); the launcher reads it from the feed when it starts a
member's agent, and the MCP endpoint refuses a subagent's calls while it is off (api/routes/mcp.py).

Revision ID: 0063_team_subagents
Revises: 0062_team_extra_computers
"""
from alembic import op
import sqlalchemy as sa

revision = "0063_team_subagents"
down_revision = "0062_team_extra_computers"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("teams", sa.Column("subagents", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade() -> None:
    op.drop_column("teams", "subagents")
