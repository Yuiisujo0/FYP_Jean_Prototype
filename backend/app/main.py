import logging

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from . import config
from .routes import database, datasets, generate, model

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s", datefmt="%H:%M:%S")

app = FastAPI(title="jwork API", version="0.1.0", description="Local-LLM workflow generation backend.")

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=config.ALLOWED_ORIGIN_REGEX,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def allow_private_network(request, call_next):
    """Chrome asks before a public site (the live jwork site) may call a server on this computer or company network."""
    response = await call_next(request)
    if request.method == "OPTIONS" and request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response


@app.on_event("startup")
def seed_pattern_library() -> None:
    """Load the example workflows (eval/tasks.json, "library" split) the first time, so retrieval works out of the box."""
    from .patterns_seed import seed_if_empty
    seed_if_empty()


@app.get("/api/health")
def health() -> dict:
    return {"status": "ok"}


app.include_router(model.router, prefix="/api")
app.include_router(generate.router, prefix="/api")
app.include_router(datasets.router, prefix="/api")
app.include_router(database.router, prefix="/api")
