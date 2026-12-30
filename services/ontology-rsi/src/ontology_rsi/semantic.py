"""Hybrid Semantic Embedding & Rerank Adapters for MemForge Ontology-RSI.

Supports:
1. OpenAI-compatible Embeddings (`/embeddings`) including Alibaba DashScope
   (`https://dashscope.aliyuncs.com/compatible-mode/v1`, e.g. `text-embedding-v3`).
2. Reranking over BOTH:
   - Alibaba DashScope native Text Rerank API
     (`https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank`, e.g. `qwen3-rerank` / `gte-rerank-v2`)
   - Standard Cohere / BGE / vLLM `/rerank` endpoints.

All clients fail-soft (graceful fallback to lexical + bi-temporal evidence scoring)
and never log API keys or raw credentials.
"""

from __future__ import annotations

import hashlib
import math
import os
from dataclasses import dataclass
from typing import Any, Protocol

import httpx


def cosine_similarity(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = 0.0
    na = 0.0
    nb = 0.0
    for x, y in zip(a, b):
        dot += x * y
        na += x * x
        nb += y * y
    denom = math.sqrt(na) * math.sqrt(nb)
    if denom <= 1e-12:
        return 0.0
    return max(0.0, min(1.0, dot / denom))


class EmbeddingProvider(Protocol):
    model: str

    def embed_texts(self, texts: list[str]) -> list[list[float]]: ...


class RerankProvider(Protocol):
    model: str

    def rerank(self, query: str, documents: list[str], *, top_n: int = 10) -> list[tuple[int, float]]:
        """Returns `(document_index, relevance_score in [0, 1])` sorted descending."""
        ...


@dataclass
class OpenAICompatibleEmbedder:
    base_url: str
    api_key: str
    model: str = "text-embedding-v3"
    dimensions: int | None = None
    timeout_sec: float = 20.0
    http_client: httpx.Client | None = None

    def _endpoint(self) -> str:
        b = self.base_url.rstrip("/")
        if b.endswith("/embeddings"):
            return b
        if b.endswith("/v1"):
            return f"{b}/embeddings"
        return f"{b}/v1/embeddings"

    def embed_texts(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        payload: dict[str, Any] = {"model": self.model, "input": texts}
        if self.dimensions is not None and self.dimensions > 0:
            payload["dimensions"] = self.dimensions

        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        client = self.http_client or httpx.Client(timeout=self.timeout_sec, trust_env=False)
        close_after = self.http_client is None
        try:
            resp = client.post(self._endpoint(), headers=headers, json=payload)
            resp.raise_for_status()
            data = resp.json().get("data", [])
            ordered = sorted(data, key=lambda item: int(item.get("index", 0)))
            return [[float(x) for x in item["embedding"]] for item in ordered]
        finally:
            if close_after:
                client.close()


@dataclass
class DashScopeOrStandardReranker:
    """Supports Alibaba DashScope native `text-rerank` AND standard `/rerank` servers."""

    base_url: str
    api_key: str
    model: str = "qwen3-rerank"
    timeout_sec: float = 20.0
    http_client: httpx.Client | None = None

    def _is_dashscope_native(self) -> bool:
        lower = self.base_url.lower()
        return "dashscope.aliyuncs.com" in lower and "/compatible-mode" not in lower

    def _endpoint(self) -> str:
        b = self.base_url.rstrip("/")
        if self._is_dashscope_native():
            if b.endswith("/text-rerank"):
                return b
            return "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank"
        if b.endswith("/rerank"):
            return b
        if b.endswith("/v1"):
            return f"{b}/rerank"
        return f"{b}/v1/rerank"

    def rerank(self, query: str, documents: list[str], *, top_n: int = 10) -> list[tuple[int, float]]:
        if not documents:
            return []
        capped_top = min(len(documents), max(1, top_n))
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        if self._is_dashscope_native():
            payload: dict[str, Any] = {
                "model": self.model,
                "input": {"query": query, "documents": documents},
                "parameters": {"top_n": capped_top, "return_documents": False},
            }
        else:
            payload = {
                "model": self.model,
                "query": query,
                "documents": documents,
                "top_n": capped_top,
            }

        client = self.http_client or httpx.Client(timeout=self.timeout_sec, trust_env=False)
        close_after = self.http_client is None
        try:
            resp = client.post(self._endpoint(), headers=headers, json=payload)
            resp.raise_for_status()
            body = resp.json()

            # DashScope native shape: {"output": {"results": [{"index": 0, "relevance_score": 0.92}, ...]}}
            results = (
                body.get("output", {}).get("results")
                if isinstance(body.get("output"), dict)
                else body.get("results")
            )
            if not isinstance(results, list):
                return []

            scored: list[tuple[int, float]] = []
            for item in results:
                if not isinstance(item, dict):
                    continue
                idx = int(item.get("index", -1))
                score = float(item.get("relevance_score", item.get("score", 0.0)))
                if 0 <= idx < len(documents):
                    scored.append((idx, max(0.0, min(1.0, score))))
            scored.sort(key=lambda pair: pair[1], reverse=True)
            return scored
        finally:
            if close_after:
                client.close()


class CachedEmbeddingIndex:
    """Content-hashed vector cache avoiding duplicate embedding API calls."""

    def __init__(self, provider: EmbeddingProvider | None = None) -> None:
        self._provider = provider
        # key -> (sha256_of_text, vector)
        self._cache: dict[str, tuple[str, list[float]]] = {}

    @property
    def enabled(self) -> bool:
        return self._provider is not None

    @property
    def model(self) -> str:
        return self._provider.model if self._provider is not None else ""

    @staticmethod
    def _text_hash(text: str) -> str:
        return hashlib.sha256(text.encode("utf-8")).hexdigest()

    def get_or_embed_batch(self, items: list[tuple[str, str]]) -> dict[str, list[float]]:
        """`items`: list of `(cache_key, text)`. Returns `{cache_key: vector}`."""
        if self._provider is None or not items:
            return {}

        out: dict[str, list[float]] = {}
        missing_keys: list[str] = []
        missing_hashes: list[str] = []
        missing_texts: list[str] = []

        for key, text in items:
            h = self._text_hash(text)
            cached = self._cache.get(key)
            if cached is not None and cached[0] == h:
                out[key] = cached[1]
            else:
                missing_keys.append(key)
                missing_hashes.append(h)
                missing_texts.append(text)

        if missing_texts:
            # Batch in chunks of 10 (DashScope text-embedding-v3 supports up to 10-25 per batch safely)
            chunk_size = 10
            for start in range(0, len(missing_texts), chunk_size):
                sub_texts = missing_texts[start : start + chunk_size]
                sub_keys = missing_keys[start : start + chunk_size]
                sub_hashes = missing_hashes[start : start + chunk_size]
                vecs = self._provider.embed_texts(sub_texts)
                for k, h, vec in zip(sub_keys, sub_hashes, vecs):
                    self._cache[k] = (h, vec)
                    out[k] = vec

        return out

    def embed_query(self, query: str) -> list[float] | None:
        if self._provider is None or not query.strip():
            return None
        key = f"q:{self._text_hash(query)}"
        res = self.get_or_embed_batch([(key, query)])
        return res.get(key)

    def dump_cache(self) -> dict[str, dict[str, Any]]:
        return {
            k: {"hash": h, "vector": vec}
            for k, (h, vec) in self._cache.items()
            if not k.startswith("q:")
        }

    def load_cache(self, raw: dict[str, Any]) -> None:
        for k, entry in raw.items():
            if isinstance(entry, dict) and isinstance(entry.get("hash"), str) and isinstance(entry.get("vector"), list):
                self._cache[k] = (entry["hash"], [float(x) for x in entry["vector"]])


def build_semantic_clients_from_env() -> tuple[EmbeddingProvider | None, RerankProvider | None]:
    """Builds optional Embedding & Rerank providers from environment (zero secret logging)."""
    emb_base = (
        os.environ.get("MEMFORGE_EMBEDDING_BASE_URL", "").strip()
        or os.environ.get("EMBEDDING_BASE_URL", "").strip()
        or os.environ.get("DASHSCOPE_BASE_URL", "").strip()
    )
    emb_key = (
        os.environ.get("MEMFORGE_EMBEDDING_API_KEY", "").strip()
        or os.environ.get("EMBEDDING_API_KEY", "").strip()
        or os.environ.get("DASHSCOPE_API_KEY", "").strip()
    )
    emb_model = (
        os.environ.get("MEMFORGE_EMBEDDING_MODEL", "").strip()
        or os.environ.get("EMBEDDING_MODEL", "").strip()
        or "text-embedding-v3"
    )
    # If DashScope compatible-mode is used with a local bge model name, default cleanly to text-embedding-v3
    if "dashscope.aliyuncs.com" in emb_base.lower() and not emb_model.lower().startswith("text-embedding"):
        emb_model = "text-embedding-v3"

    embedder: EmbeddingProvider | None = None
    if emb_base and emb_key:
        embedder = OpenAICompatibleEmbedder(base_url=emb_base, api_key=emb_key, model=emb_model)

    rerank_base = (
        os.environ.get("MEMFORGE_RERANK_BASE_URL", "").strip()
        or os.environ.get("RERANK_BASE_URL", "").strip()
    )
    rerank_key = (
        os.environ.get("MEMFORGE_RERANK_API_KEY", "").strip()
        or os.environ.get("DASHSCOPE_API_KEY", "").strip()
    )
    rerank_model = (
        os.environ.get("MEMFORGE_RERANK_MODEL", "").strip()
        or os.environ.get("RERANK_MODEL", "").strip()
        or "qwen3-rerank"
    )
    # If user explicitly set DASHSCOPE_API_KEY without a custom local rerank URL (or explicitly requests dashscope rerank)
    if not rerank_base and os.environ.get("DASHSCOPE_API_KEY", "").strip():
        rerank_base = "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank"
        rerank_model = os.environ.get("MEMFORGE_RERANK_MODEL", "").strip() or "qwen3-rerank"

    reranker: RerankProvider | None = None
    if rerank_base and rerank_key:
        reranker = DashScopeOrStandardReranker(base_url=rerank_base, api_key=rerank_key, model=rerank_model)

    return embedder, reranker
