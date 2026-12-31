"""teams.extra_computers: computers the owner added to a running team that have not started yet

The owner's Add computers on the team page sets it, and the main Lead's next start uses it up (api/teams.py
`add_computers`).

Revision ID: 0062_team_extra_computers
Revises: 0061_team_away
"""
from alembic import op
import sqlalchemy as sa

revision = "0062_team_extra_computers"
down_revision = "0061_team_away"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("teams", sa.Column("extra_computers", sa.Integer(), nullable=False, server_default="0"))


def downgrade() -> None:
    op.drop_column("teams", "extra_computers")
