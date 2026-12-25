# Changelog

## [0.3.0] - 2026-12-25

- Added built-in 384-dim local multilingual Embedding Worker (`__local__`) with pinned real Hugging Face commit SHA / SHA-256 verification for `Xenova/multilingual-e5-small` and `bge-small-zh-v1.5` (#209).
- Added DNS-pinned HTTPS SSRF/DNS-rebinding protection for model downloads (#209).
- Added PM-417 timeout/cancellation, LRU caching, in-flight concurrent request deduplication, and PM-474 flat degraded status reporting (#209).
