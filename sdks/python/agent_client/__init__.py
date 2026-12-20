"""Python client for the coding-agent backend (skills + chat over HTTP).

Quick start::

    import os
    from agent_client import AgentClient

    agent = AgentClient(
        base_url="http://localhost:4567",
        jwt_secret=os.environ.get("AGENT_JWT_SECRET"),
        email="service@example.com",  # decides the pinned workspace
    )

    print(agent.list_skills()["skills"])
    print(agent.invoke_skill("draft-report", {"topic": "release notes"})["result"])
"""

from .auth import mint_jwt
from .client import AgentClient, collect_text
from .errors import AgentClientError

__all__ = [
    "AgentClient",
    "AgentClientError",
    "mint_jwt",
    "collect_text",
]

__version__ = "0.1.0"
