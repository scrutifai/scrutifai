"""teams.away_at: when the owner pressed Stepping away, or null

While it is set the agents ask everything at once and never wait for the owner's answer (api/teams.py `set_away`).
0060 is taken by the hosted service's consent_detail, which also follows 0059: where both are present, the hosted
branch joins the two heads.

Revision ID: 0061_team_away
Revises: 0059_github_repos
"""
from alembic import op
import sqlalchemy as sa

revision = "0061_team_away"
down_revision = "0059_github_repos"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("teams", sa.Column("away_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column("teams", "away_at")
