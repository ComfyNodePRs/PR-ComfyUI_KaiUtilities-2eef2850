# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A ComfyUI custom node package that adds `KaiCivitaiLoRALoader` — a LoRA loader that fetches and displays Civitai metadata (trigger words, preview images) via the Civitai API. Installed into ComfyUI's `custom_nodes/` directory.

## Architecture

**Backend (Python)**
- `__init__.py`: Node registration, HTTP route handlers (`/kai/civitai/fetch`, `/cache/{hash}`, `/image/{hash}/{index}`), concurrent deduplication with refcounted asyncio locks
- `nodes.py`: `KaiCivitaiLoRALoader` node class — inherits ComfyUI's built-in `LoraLoader`, adds `trigger_words` and `civitai_json` outputs
- `civitai_client.py`: SHA256 file hashing (sync + async variants), Civitai API client, image downloading with streaming
- `cache_manager.py`: Local JSON/image cache with 7-day TTL, stale cache allowed during node execution

**Frontend (JavaScript)**
- `frontend/kai_civitai_lora.js`: ComfyUI frontend extension that adds a "Fetch Civitai Info" button, trigger words display, preview image rendering with pagination/NSFW blur, and LRU image cache (max 50)

**Key Design Constraints**
- Node `FUNCTION` methods run synchronously in ComfyUI worker threads — use `compute_file_hash_sync()` and `cache_manager.get_cache_for_file_sync()` in the node path
- HTTP routes run in the async event loop — use `compute_file_hash()` async variant there
- Network fetching is frontend-triggered only; node execution never blocks on API calls
- `PromptServer` import is wrapped in `try/except` so the module can be imported outside ComfyUI (e.g., in tests)

## Commands

**Run tests** (requires ComfyUI source on `PYTHONPATH`):
```bash
PYTHONPATH=/path/to/ComfyUI:$PYTHONPATH python -m pytest tests/ -v
```

Note: Tests use `sys.path.insert` with hardcoded paths to find ComfyUI imports. If your ComfyUI checkout is at a different path, tests may fail with import errors.

**No build/lint step** — this is a pure Python + vanilla JS project with no package manager, bundler, or build configuration.

## Important Conventions

- **Python 3.10 compatibility**: Do not use `datetime.fromisoformat()` with timezone offsets (only supported in 3.11+). Use `datetime.strptime()` with manual `replace(tzinfo=timezone.utc)`.
- **Hash cache key format**: `_hash_cache` uses `"{path}:{mtime}"` to auto-invalidate when files change.
- **Lazy import in `cache_manager.py`**: `_import_compute_file_hash_sync()` avoids circular dependency at import time. When mocking in tests, patch `_import_compute_file_hash_sync` rather than `compute_file_hash_sync` directly.
- **Security**: All HTTP endpoints validate `lora_name` against `folder_paths.get_filename_list("loras")` whitelist. Image serving validates hash format (64 hex chars) and uses `os.path.realpath()` + prefix check to prevent path traversal.
- **Concurrent deduplication**: `_fetching_locks` uses a separate `_fetching_locks_lock` for atomic creation. Locks are reference-counted and cleaned up only when refcount reaches zero (never clean inside `async with lock`).
