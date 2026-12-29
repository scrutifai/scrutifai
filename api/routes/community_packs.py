"""`GET /community-packs`: the community list for the Community page, in both editions (api/community_packs.py).

For a signed-in person, as `GET /me` is. It only reads: the answer is the same for everyone, and nothing in it is
installed by the server.
"""

from fastapi import APIRouter, Depends

from api import community_packs
from api.auth import current_user
from db.models import User

router = APIRouter()


@router.get("/community-packs")
async def get_community_packs(user: User = Depends(current_user)):
    return await community_packs.listing()
