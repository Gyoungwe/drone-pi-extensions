# Changelog

## [0.3.3] - 2026-12-27

- Bundled synced `node-runtime/scrub-secrets` rules covering single- and double-quoted `Bearer` and `Authorization` header values (Item #656).

## [0.3.2] - 2026-12-26

- Allowed RFC 2544 Clash/Surge/Mihomo TUN Fake-IP (`198.18.0.0/15`) addresses returned by DNS for non-IP-literal download hostnames in `local-laya-download`, while continuing to strictly reject direct IP literals and private, loopback, link-local, and metadata ranges (#216).

## [0.3.1] - 2026-12-26

- Allowed regional Hugging Face Xet and LFS CDN redirect hosts (`*.cdn.hf.co`, `*.xethub.hf.co`, `cdn-lfs-*.hf.co`) to fix local semantic embedding model download failures (#214).
- Hardened `local-laya-bridge` with `req.headersDistinct` `Host` and `Sec-Fetch-Site` DNS-rebinding guards (#212).
- Explicitly enforced `0600` file permissions in `fs-atomic` writes (#212).

## [0.3.0] - 2026-12-25

- Added built-in 384-dim local multilingual Embedding Worker (`__local__`) with pinned real Hugging Face commit SHA / SHA-256 verification for `Xenova/multilingual-e5-small` and `bge-small-zh-v1.5` (#209).
- Added DNS-pinned HTTPS SSRF/DNS-rebinding protection for model downloads (#209).
- Added PM-417 timeout/cancellation, LRU caching, in-flight concurrent request deduplication, and PM-474 flat degraded status reporting (#209).
