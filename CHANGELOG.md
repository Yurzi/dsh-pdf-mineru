# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)

## 0.2.9

### Changed

- Require DSH `>=0.4.0-rc.1 <0.5.0-0`, align peer ranges, development pins and Cordis dependencies, and declare the settings page’s credential service as `remote:credentials`.
- Use `registerTestAgent` in host fixtures and type-check browser tests separately from host tests so the two Connection service declarations stay in their respective environments.

### Fixed

- Allow DSH 0.4.0-rc.1 to load the plugin. The previous engine and peer ranges excluded the entire 0.4 series ([#10](https://github.com/Yurzi/dsh-pdf-mineru/issues/10)).
- Prevent spurious `STORAGE_LOCKED` failures when two processes migrate an idle v2 storage fence. A replaced fence is reopened once and must be a stable v3 record matching the existing host identity.

## 0.2.8

### Changed

- Raise the minimum DSH baseline to `>=0.3.0-rc.1 <0.4.0-0` and Node.js to `^24.22.3 || >=26.13.1`; align DSH peers, exact development SDK pins, Cordis vendor packages (`4.2.0`/`1.10.0`/`3.20.0`), React 19, and CI runtimes with `0.3.0-rc.1`.
- Update the client entry, settings components, and tsdown bundler config to use `/client` subpath imports/augmentations (`@deepseek-ai/dsh-client-ui-slots/client`, `@deepseek-ai/dsh-client-ui-primitives/client`) and export compiled CSS module stylesheets via `meta().stylesheets` for `DocumentStyles` lifecycle management.
- Migrate real-composition and package/E2E test suites from removed `@deepseek-ai/dsh-tool-executor-{native,ptc}`, `Session.create`, `tools.schemas()`, and `loadOverlayPatches` to `@deepseek-ai/dsh-tool-registry-{native,ptc}`, `SessionDataService`/`SessionStore`, `tools.getAll()`, `renderToolsSdk`, and `overlayPaths`.

### Fixed

- Wrap `WebRoute.auth` and forward the admitted `PeerScope` third argument in `registerLoopbackRpc` so loopback enforcement runs before route authorization and RPC requests work on `0.3.0-rc.1` `WebServer`.
- Initialize the settings controller mutation lock `useRef` with `undefined` for React 19 type compatibility.

## 0.2.7

### Fixed

- Pass `ELECTRON_RUN_AS_NODE=1` to the local PDF.js page-rendering worker when the host runtime is Electron (`process.versions.electron`), so `read_pdf` original-page view (`view: "page"`) works in DSH Desktop without requiring Poppler ([#8](https://github.com/Yurzi/dsh-pdf-mineru/issues/8)). Poppler subprocesses and plain Node.js hosts keep the existing four-variable environment allow-list.
- Report empty or malformed PDF.js worker stdout on exit `0` as a renderer protocol failure (`PROVIDER_UNAVAILABLE`) instead of `INVALID_REQUEST` (`PDF.js returned invalid page metadata`), distinguishing an unexecuted worker from a corrupt or encrypted PDF ([#8](https://github.com/Yurzi/dsh-pdf-mineru/issues/8)).

## 0.2.6

### Fixed

- Persist a stable per-storage-root host identity (verified against a hashed OS machine identifier when available) instead of hashing `os.hostname()` into `.process.lock` and owner records, so a DHCP / reverse-DNS hostname change no longer permanently fail-closes plugin activation. Idle v2 fences migrate safely to protocol v3; foreign machines and leftover owners from a mismatched hostname still fail closed ([#7](https://github.com/Yurzi/dsh-pdf-mineru/issues/7)).

## 0.2.5

### Changed

- Self-hosted `self-hosted-v1` now speaks the MinerU 4.1+ Tasks API only (`POST /v1/tasks`, `GET /v1/tasks/{task_id}`, per-file `result_url`). Connection tests look for `features.task_output_formats` including `default` and `sources` including `upload`.
- MinerU 4.1+ no longer returns `model_output.json`. Canonical requests for this provider omit the `model-output` artifact, which changes cache identity; previously cached 4.0 results are not reused.

### Removed

- Support for the MinerU 4.0.x Jobs API (`/v1/uploads`, `/v1/parse/jobs`, `output_formats: zip`). Deployments still on 4.0.x need to upgrade to MinerU 4.1 or later.

### Fixed

- Self-hosted MinerU 4.1+ (including 4.2.x) can be used again: connection tests no longer report a missing zip output, and parsing follows the Tasks protocol ([#6](https://github.com/Yurzi/dsh-pdf-mineru/issues/6)).

## 0.2.4

### Changed

- Raise the minimum DSH baseline to `>=0.2.2-rc.5 <0.3.0-0`; align DSH peers, exact development SDK pins (including `@deepseek-ai/dsh-error`), and E2E host-plane GUI exclusions (`open-in-app`, `directory-picker`, `harness-dev-context`, `client-hmr`) with `0.2.2-rc.5`.

## 0.2.3

### Changed

- Require DSH `>=0.2.2-rc.1 <0.3.0-0` and Node.js `>=24.9.0`; align DSH peers, exact development SDK pins, Cordis vendor packages and CI runtimes with the new baseline.
- Migrate native/PTC composition and installed-host tests to explicit host executors and the batch tool-execution contract; the plugin still only registers its tools and does not choose the host executor.
- Clarify that a background parse summary is delivered first either in a completion notification or through `job_output`; an already delivered inline summary need not be returned again. Parsed evidence remains available through `read_pdf`.

### Fixed

- Read the host’s effective configuration rather than raw expression input, preserving host evaluation and rejected-candidate isolation. Explicit saves no longer re-validate raw expressions as runtime values, while preserving the existing historical migration path.

## 0.2.2

### Fixed

- Self-hosted MinerU 4.x (V1) failures now carry the server's error code and message instead of only the HTTP status, for example `engine_dead`, `invalid_api_key`, `quality_tier_unavailable`, `upload_not_found` or `file_not_found`. This covers API requests, byte uploads, result downloads and per-file job errors (`parse_failed`, `engine_dead`, a Router's `upstream_job_lost`). The code is also kept as the failure's `providerCode`; credentials stay redacted and the status-to-error mapping, including retryability, is unchanged.
- A failed connection test shows the server's diagnostic next to "Service unavailable" or "API key was rejected".
- Original-page view (`read_pdf` with `view: "page"`) works on Windows with a non-English system locale ([#5](https://github.com/Yurzi/dsh-pdf-mineru/issues/5)). Poppler printed the `CreationDate` time-zone name in the system code page, so `pdfinfo` output was rejected as invalid UTF-8 and every dated PDF failed. Only the `Pages:` line is now read, and renderers run with `TZ=UTC`.
- The PDF.js page renderer no longer fails on Windows: its resource URLs ended with `\` instead of the `/` PDF.js requires. Such configuration faults are now reported as renderer failures instead of an invalid PDF.

### Changed

- Self-hosted V1 test fixtures and scenarios follow MinerU 4.0.12 responses: Middle JSON 2.0, caption anchors in structured content, versioned virtual-model tiers, latched engine failures, expired uploads and outputs, and Router job loss. No configuration change is needed.

## 0.2.1

### Added

- Show a localized title, description and icon for the plugin on the DSH Plugins page and in market indexes (`locale/en.json`, `locale/zh.json`, `assets/icon.svg`).
- Revision-aware settings saves: the settings page now detects configuration changed by another window or process since it was loaded, refuses to overwrite it (`mineru/conflict`), and asks you to reload.
- Background jobs record the tool call that started them, so native and `run_code` calls are attributed correctly in DSH.
- End-to-end tests (`pnpm run test:e2e`, run locally) against an isolated install of the DSH release named by the `engines.dsh` lower bound: the packed plugin is installed with `dsh plugin add` and checked in the composed `web` profile (bundle defaults, production dependencies, tool registration, PDF.js page rendering from the installed package), and the settings page is driven in a real `dsh web` with headless Chromium (owner RPC, saves, revision conflicts, credential storage, connection test, cache maintenance).

### Changed

- Require DSH `>=0.2.1-rc.2 <0.3.0-0`. Compatibility is decided by `engines.dsh` alone; DSH runtime peers use the same range. Upgrade in place with **Update** on the Plugins page, or `dsh plugin remove` followed by `dsh plugin add`.
- A relative `file_path` now resolves against the session's current working directory, so it follows `working_directory` changes. The path is resolved once per call; `async_parse_pdf` pins it at submission. `attachment_id` is unaffected.
- Background job IDs are issued by DSH (for example `mineru-3f9c…`) instead of a sequential `mineru-N`; treat them as opaque.
- Settings and storage maintenance RPC now require the DSH owner principal in addition to a loopback Host. Destructive maintenance still needs a preview and explicit confirmation.
- A credential stored in DSH now takes precedence over an environment variable of the same name; the plugin reads `process.env` directly only on hosts without a credential service.
- Redesign the settings page into two tabs, "Service & parsing" and "Storage", built from DSH primitives: human-readable Provider names, an inline connection test, durations in seconds/hours, a save bar that appears only with unsaved changes, and preview-then-confirm dialogs for cache clearing and quarantine cleanup.
- `read_pdf` presentation metadata is now a compact summary (IDs, source, status and counts) instead of a copy of the result, which keeps nested `run_code` call logs small. The tool result itself is unchanged.
- Restructure the documentation: user configuration and storage operations move to `docs/configuration.md`, contributor workflow and release steps to `CONTRIBUTING.md`.

### Removed

- The separate garbage-collection preview in storage maintenance. The cache-clear dry run is the single preview, and its confirmation token authorizes the deletion.
- Generated `lib/` output is no longer committed to git (the npm package still ships the built bundles and PDF.js worker); build locally before a `link:` install. TypeScript declarations (`lib/types`) are no longer published.
- The public `MinerUService` and `parseReadInput` exports, replaced by `ParseService`, `ReaderService` and `parseReadArguments` for offline smoke scripts.
- The private `smoke:reader-cache` script, which depended on a fixture that was never distributed.
- The `verify:gui` script, which injected the client bundle into an already running DSH Web with browser-side fixtures, and the manual packed-artifact smoke (`scripts/smoke-reader-package.mjs`); `pnpm run test:e2e` covers both against a real, isolated DSH.

### Fixed

- A relative `file_path` no longer selects a same-named file in the session's original directory after the working directory changes.
- CI now runs lint, typecheck (including tests), build and tests on every push and pull request; the publish workflow verifies that the tag matches the package version and builds before testing.

## 0.2.0

### Added

- Add configuration schema 3 with ordered 1→2→3 in-memory migrations, safe default filling for historical values, collision-safe IDs and value-free migration metadata. Startup never writes configuration; explicit save persists the complete migrated snapshot through the host ConfigEditor transaction, including repaired non-form fields.
- Add an explicit `self-hosted-v1` Provider for MinerU 4.x upload sessions, parse jobs and ZIP artifacts, alongside `self-hosted-legacy-v2` and `official-v4`.
- Add per-profile V1 tier and OCR mode (auto/txt/ocr), and discover deployed tiers/output/source capabilities with health and tiers requests before uploading.
- Provide three independently editable settings profiles, protocol-specific controls, bilingual guidance, editable deployment cache revision, and stale-probe invalidation without auto-saving drafts.

### Changed

- Standardize source, API identifiers, tests and generated declarations on `self-hosted-v1` / `self-hosted-legacy-v2` with separate Provider implementations. Explicit selection replaces automatic protocol fallback; V1 no longer interprets a legacy backend map as a tier.
- Reject cross-protocol configuration fields. V1 keeps shared legacy/cloud defaults in drafts but does not apply them to requests or cache semantics. V1 provenance.model is null rather than a claimed pipeline/vlm engine.
- Normalize MinerU 4.x ZIP entries and structured documents through the existing bounded artifact pipeline, preserving metadata and real asset references.
- Declare the host ConfigEditor runtime peer used by complete migration saves, aligned with the existing DSH 0.2.0-rc.2 baseline.
- Historical self-hosted-v2 profiles migrate to self-hosted-legacy-v2 and drop their V1-only tier; users of the former automatic V1 detection must explicitly select V1. Missing configuration versions mean schema 2; unknown future versions remain errors. Configuration advances to schema 3; artifacts, cursor v3, index v2, native jobs and tool arguments are not migrated.

### Fixed

- Preserve valid coupled retry/ZIP-limit values when other historical fields are invalid, and persist repaired non-form fields atomically on explicit migration save rather than leaving invalid raw values behind.
- Isolate V1 results by tier and effective OCR mode instead of reusing another tier/mode result; transport retries cover result-body interruption after HTTP 200, while cancellation and byte limits remain terminal.
- Preserve drafts and maintenance confirmation boundaries when switching protocol-specific forms. Legacy submissions no longer contact a V1 detection endpoint.

## 0.1.5

### Changed

- Raise the minimum DSH host to 0.2.0-rc.2 and runtime DSH peers to ^0.2.0-rc.2; pin every development DSH SDK package and workspace release-age exclusion to the exact rc.2 baseline and refresh the lockfile. Cordis, Cosmokit and Schemastery retain the unchanged upstream minimum versions.
- Align package-contract, native-job and loopback RPC regressions with the published rc.2 SDK, and guard workspace release-age exclusions against baseline drift.
- Document rc.2 compatibility boundaries and the uninstall/reinstall upgrade flow, including Desktop profile initialization and platform-specific native renderer verification.

### Fixed

- Restore the offline local/installed-package page smoke fixture's optional attachment injection, so the complete plugin activation chain can exercise both renderers without weakening capability checks; add a built-bundle regression.

Provider/config/cache formats, cursor v3, index v2, native-job semantics and tool arguments are unchanged; existing parsed caches require no migration or re-upload. Upgrade the DSH host before installing this plugin version.

## 0.1.4

### Changed

- Raise the minimum DSH host to 0.2.0-rc.1 and runtime DSH peers to ^0.2.0-rc.1; pin development SDK packages and workspace release-age exclusions to the exact new baseline and refresh the lockfile.
- Align package-contract, native-job and loopback RPC regressions with the published 0.2.0-rc.1 SDK; cover inherited bundle configuration when a profile overrides only non-config entry options.
- Document the 0.2 compatibility boundary: native jobs, attachment selection, PTC schemas, bundle configuration slots and loopback RPC retain their existing contracts. The plugin does not require the optional schedule bundle or call the changed native-command API.

Provider/config/cache formats, cursor v3, index v2 and tool arguments are unchanged; existing parsed caches require no migration or re-upload. Upgrade the DSH host before installing this plugin version.

## 0.1.3

### Changed

- Require DSH >= 0.1.7-rc.2 in engines and runtime peers; pin development SDK packages and workspace release-age exclusions to DSH 0.1.7-rc.2.
- Align integration tests, package manifests, and loopback RPC comments with DSH 0.1.7-rc.2.

Provider/config/cache formats, cursor v3, index v2, native jobs, and plugin configuration UI are unchanged; existing parsed caches require no migration.

## 0.1.2

### Added

- Report bounded, invocation-local parse phases through the native JobHandle progress surface, with a 48,000-byte model job output limit. Cache hits skip the waiting phase; progress never includes provider refs or sensitive request data.
- Add integration regressions against the published 0.1.7-rc.1 LocalJobRegistry for owner isolation, controller admission, consume-once final results, progress and kill/owner/plugin teardown, plus TypeScript/Python PTC schema projections.
- Add GUI boot diagnostics and an explicit browser-fixture-only unrelated-plugin exclusion option without changing the running host profile.

### Changed

- Move the custom MinerU configuration page from the global Settings navigation to its Plugins bundle detail via the public `plugins.bundle.config` slot keyed by `dsh-pdf-mineru`. Preserve draft state, explicit saves, credential handling and maintenance confirmations; align client dependencies and GUI navigation checks with the plugin manager contract.
- Require DSH >= 0.1.7-rc.1 in engines and runtime peers; pin development SDK packages to that release, align Cordis/Schemastery versions, and replace the retired code-runtime dependency with ptc-runtime.
- Use SessionId job ownership and JobOutcome.result for both success summaries and failures. Keep lifecycle, output consumption, notification/wakeup and archive admission in the host registry; cancellation still stops only the current shared-operation waiter.
- Read attachment references from the current first-class tool-role message surface instead of the removed nested tool-result block protocol. Exact reference handoff and visible-session-only access are unchanged.
- Replace local Client slot/context type shims with published Locale, Connection, Remote and renderer/slot contracts. Preserve explicit draft saving, maintenance confirmation and channel-local loopback restrictions alongside native operator-Peer authentication.

### Fixed

- Fix activation on DSH 0.1.7-rc.1 after removal of settings.register: consume Loader Config volatile references and published SettingsForms types, with automatic forms disabled for the custom draft/confirmation page.
- Save complete live fields to the actual profile entry id, preserving ordinary restart-only fields and explicit defaults over inherited profile values. Validate the complete domain config before persistence; avoid settings writes during activation.
- Cover activation, live updates without remount, profile persistence/restart, invalid-write rejection and inherited-default overrides using the published SettingsForms, ConfigEditor and Loader.

Provider/config/cache formats, cursor v3, index v2 and local page rendering are unchanged; existing parsed caches require no migration.

## 0.1.1

### Added

- Accept `attachment_id` as an alternative to `file_path` in `read_pdf` content, cursor and page requests and in `async_parse_pdf`. Both source fields are optional in schemas; exactly one is required at runtime, and callers should retain the same source selector on continuation; existing cursor identity validation is unchanged.
- Resolve full SHA-256 content IDs or unique 8–64 hexadecimal digest prefixes (optionally `sha256:`-prefixed) from current-session visible file and nested tool-result refs. Reject ambiguous matches and pass the exact matched ref to DSH `fileHostPath`; compacted-out refs are not searched.

DSH retains ownership of stored files. Hosts without local-path capability return `UNSUPPORTED_OPTION`; no stream materialization, new integrity checks, storage migration or Provider changes are introduced.

## 0.1.0

### Added

- Added eight accessible settings cards with configuration summaries, expand/collapse-all controls, native keyboard-navigable Provider selection, and bilingual labels. Collapsed panels remain mounted to preserve form drafts.
- Added browser regressions for keyboard navigation, disclosure state, draft preservation, load-error recovery, immutable security limits, dark/light themes, and narrow-pane overflow, plus bilingual dictionary coverage.

### Changed

- Redesigned the MinerU settings page with DSH theme-aware cards, lightweight SVG icons, clearer action hierarchy, and progressive disclosure for advanced configuration. Narrow settings panes use compact layouts, and reduced-motion preferences are respected.
- Refreshed setup instructions and the settings preview to match the current configuration page. Existing Provider, credential, numeric validation, storage-maintenance, reader cursor v3, and index v2 contracts remain unchanged.

### Fixed

- Show configuration load failures with an explicit retry action instead of leaving the page in an ambiguous loading state.
- Display restart-only security limits as disabled controls rather than accepting edits that the running host cannot save. Preserve explicit preview/confirmation boundaries for destructive maintenance operations.

## 0.0.15

### Added

- Added a local PDF.js 6.3.289 + @napi-rs/canvas 1.0.9 subprocess fallback for original-page rendering. Normal installation includes renderer dependencies and package-local font/CMap/WASM resources; no system Poppler installation is required on supported native platforms.
- Added explicit original-page renderer identity to result types, strict tool output schemas, Native text and presentation metadata; physical page-count provenance distinguishes pdfinfo from pdfjs.
- Added deterministic backend-selection regressions, isolated PDF.js worker tests, full-tool offline auto/fallback smoke modes and an installed-package smoke from an unrelated working directory.

### Changed

- Keep Poppler preferred; fall back only when an executable is missing or explicitly unavailable in the execution environment, never for PDF failures, page/hash validation, cancellation, timeout or resource limits.
- Both backends share one checked snapshot, concurrency slot and total deadline. PDF.js parsing and Canvas allocation run only in a fixed child process with bounded output and local package resources; cancellation waits for process reaping before cleanup.
- Ship the unbundled PDF.js subprocess entry explicitly and keep native/PDF runtime dependencies external to host/client bundles. Document native-platform installation conditions, resource controls and fidelity differences without claiming OS sandbox isolation or pixel equivalence.

### Fixed

- Preserve cancellation and the shared deadline when temporary cleanup completes late; cleanup failures cannot replace an already determined primary error.
- Distinguish Poppler output I/O failures and abnormal process termination from invalid PDFs without retrying another backend.
- Reject truncated/corrupt PNG containers with bounded chunk, checksum and end-marker validation before attachment delivery.

Reader cursor v3, index v2, Provider contracts and parsed cache formats remain unchanged.

## 0.0.14

This release includes the bounded-reader work recorded under 0.0.13; the previous published release is 0.0.12.

### Fixed

- Kept the continuation cursor explicitly nullable in every read response, including completed selections.
- Cursor continuations now inherit the caller's image presentation intent; explicit `inline_images` overrides update the next cursor without bypassing current model capabilities or image budgets.
- Restored reference lists and other supported `list_items` content from cached MinerU results without reparsing, renumbering or fabricating text.
- Scoped block quality diagnostics to the actual delivered text, including TOC, table, search and continuation selections; document/selection notices are not replayed on every chunk.
- Recognized known header/footer/page-number/footnote and flat reference blocks instead of emitting misleading unknown-type warnings for them.

### Added

- Added stable structured `diagnostics`, advisory formula `verification_hints`, and `provenance` separating upstream parsing configuration from index/reader versions. Unknown upstream engine versions are explicitly null.
- Added bounded inline-gap diagnostics and dual-provider offline review-paper regressions; suspect formulas remain unchanged and are never silently repaired.
- Added explicit `metadata_shortened` markers when quality/provenance metadata cannot fit a small output budget.

### Changed

- Consolidated interim implementation reports into the maintained PDF reading guide and refreshed README/architecture documentation.
- Reader cursor v3 persists image intent and rejects v1/v2 tokens with a restart instruction. Index v2 reprojects existing immutable artifacts; it does not invalidate parse caches or automatically upload documents.

## 0.0.13

### Added

- Added stable result-bound block IDs, original figure/table labels, literal document search (`query`), and exact block reading (`block_id`).
- Added local original-page verification (`view: "page"`) using bounded Poppler processes, private streaming snapshots, source SHA-256 checks, cancellation, and cleanup, without Provider upload.
- Added nested MinerU span normalization preserving inline mathematics, value-free bounded fidelity diagnostics, and explicit per-chunk visual coverage.
- Added an opt-in offline built-plugin smoke test (`smoke:reader-local`) and model-workflow regression fixtures.

### Changed

- Default read response budget is now 12,000 UTF-16 units; body chunks are capped at 8,000 units, with an additional 48,000-byte JSON/prose ceiling. Explicit larger response configurations no longer expand individual body chunks.
- Default reading omits exported cache paths and duplicate TOC metadata. Use `focus: "artifacts"` for exports and `focus: "toc"` for a complete resumable outline.
- **Reading cursor v2:** projection changes invalidate v1 cursors explicitly; restart without a cursor. Continuations are cache-only and bind selected text plus manifest artifact identity; cache eviction never silently triggers a new upload. Parsed cache manifests and Provider cache semantics are unchanged.
- Distinguished authoritative page metadata from a content-list lower bound and rejected page filtering that would silently discard unlocated evidence.
- Clarified that text completion does not guarantee OCR fidelity or image attachment coverage.

### Fixed

- Stopped renumbering original figure labels after page selection, and stopped replaying preceding indexed figures on text continuation.
- Kept complete outlines available instead of silently truncating Markdown fallback headings.
- Prevented the native renderer from preserving a misleading complete footer after emergency output truncation.

## 0.0.12

### Added

- Pruned default configuration values on save via `pruneConfigToDiff` so that unchanged defaults are not written to `settings.yaml`, preventing user configuration bloat.
- Added automatic startup slimming via `detectBloatedSettingsOps` and `settings.mutate` to clean up legacy bloated default entries from existing `settings.yaml` files.
- Added page-level "Reset to Defaults" and section-level "Reset" controls in the Web settings UI to easily restore default values.

### Changed

- Raised the minimum supported DSH version to `0.1.5-rc.2` and aligned DSH runtime peers, development dependencies, and the lockfile with that release. Node.js requirements, Provider configuration, cache formats, and tool arguments are unchanged.
- Use typed live Agent/session route access for image-capability detection, retaining request-header precedence, Agent-option fallback, and conservative handling of unavailable model metadata.
- Replace obsolete Host, Tool, and Connection ambient declarations with published types; align client RPC calls and tool schema inference with the rc.2 contracts.

### Fixed

- Explicitly inject both `connection` and `webServer` for RPC registration now that Connection no longer requires WebServer. Headless hosts retain both model tools without attempting HTTP route registration.
- Use a caller-local guarded route registrar to handle Cordis service-getter dependency scoping and enforce loopback-only RPC access independently of the unsupported `authority` argument, while retaining native Connection authentication and response handling.
- Include required empty `details` in RPC error envelopes so rc.2 clients retain actionable MinerU errors instead of rejecting the wire response.

## 0.0.11

### Added

- Added the live `output.maxInlineImages` setting for configuring the per-`read_pdf` inline image budget, defaulting to 6.
- Added `artifacts` focus option to `read_pdf`, gating secondary artifact file paths (such as `layout.json` and `model.json`) so they are omitted by default unless explicitly requested.
- Added automatic legal document boundary clamping (`narrowPageSelection`) for page range selections in `read_pdf`.

### Changed

- **Storage protocol upgrade (Breaking Change):** Stop every MinerU process sharing the root before upgrading. `.process.lock` is now a persistent version fence, not a lock to delete at normal shutdown. Local hard-link support and shared PID visibility are required; NFS/cross-host locking is not supported.
- **Configuration schema v2 (Breaking Change):** Versioned the current plugin configuration as schema v2 and added a bounded v1 migration that validates and removes obsolete `defaults.artifacts` and `limits.maxFilesPerRequest` fields before persisting the canonical v2 settings.
- **Continuation cursor contract (Breaking Change):** Replaced numeric line offsets (`read_offset_line`) with an opaque Unicode-safe `cursor` token for partial reading continuations.
- Cleaned up output prose presentation: removed verbose result headers and redundant manifest paths, displaying clear page range, total page count, and standardized figure labeling (`Figure N (Page X, "Title")`).
- Unified configuration parsing, snapshotted execution settings, and made startup-bound storage/payload limits explicit. Split settings sections and preserved numeric input drafts.
- Separated parse synopsis from body projection and aligned required tool schemas, English guidance, and actionable RPC failures.
- Consolidated current usage, architecture, deployment limits, and upgrade guidance; removed obsolete lock instructions and temporary audit/work logs.

### Fixed

- Ensured all tool outputs strictly conform to lossless JSON by omitting undefined optional properties instead of serializing `undefined`.
- Removed the obsolete `defaults.artifacts` field from the shipped Cordis configuration, restoring Host startup under strict configuration validation.
- Routed async completion through a separate bounded synopsis API instead of Markdown projection flags; oversized/invalid optional summary indexes now degrade explicitly without masking cache-integrity failures.
- Charged consumed image bytes on partial-read, final-stat, and close failures; required actual normalized attachment sizes and propagated cancellation after the final image.
- Replaced instance-held lock bypass and unsafe stale-file reclamation with scoped, cancellable local-filesystem bakery coordination and explicit mutation authority.
- Protected readers, image processing, producers, staging cleanup, and destructive maintenance across processes sharing a storage root; rejected symlinked traversal and publication ancestors.
- Added exact, Unicode-safe `read_pdf` continuation cursors and honest out-of-range/unsupported-selection errors; Native output includes the actual continuation token.
- Restricted image reads to manifest-declared artifacts, bounded attachments, and separated stable Figure identifiers from successful attachment order.
- Made cache reads non-mutating and published-result isolation explicitly guarded; the first valid publication wins for equivalent content even when filenames or nondeterministic provider bytes differ.
- Bounded maintenance traversal and exposed incomplete statistics as lower bounds in the settings UI.

### Removed

- Removed unused HTTP/transient-reference wrappers, batch router/coordinator code, migration naming, and transitional cache-key/presentation aliases.

## 0.0.10

### Fixed

- Guarded `shouldInline` in `read_pdf` to only activate when `focus` includes the image modality, preventing inline image emission for non-image focus modes (`toc`, `text`, `table`).
- Prevented `inlineImagesForSingleResult` from falling back to full document scanning when `ordered_images` for candidate pages is empty, adding comprehensive regression tests for per-page image isolation.

## 0.0.9

### Added

- Added `toc` option (with `outline` alias) to `focus` parameter in `read_pdf`, formatting and projecting document table of contents with hierarchical indentation and page indexing as Markdown.
- Added comprehensive unit tests covering TOC markdown formatting, focus normalization, and outline-only content projection.

### Fixed

- Omitted undeclared internal `attachmentRef` property from `inlined_images` tool output items to strictly conform to `readPdfResultSchema` (`additionalProperties: false`), reconstructing `ImageAttachmentRef` within `renderResult`.

## 0.0.8

### Changed

- Refactored model tool surface to decoupled, specialized single-document tools: `read_pdf` (synchronous reading with page slicing via `pages`, content focus filtering via `focus`, and reading-order multimodal figure inlining) and `async_parse_pdf` (native background parsing with document structure summary).
- Enforced single `file_path` across tools, pipeline, Zod schema, and SettingsPage, removing multi-file parameters (`file_paths`) and `maxFilesPerRequest` limit while preserving underlying provider batch primitives.
- Completely decoupled proprietary MinerU parameters (`model`, `ocr`, `formula`, `table`, `language`, `artifacts`, `max_inline_images`) from tool arguments; always request all artifacts from providers for permanent local caching.
- Replaced markdown preview fields with full `markdown_content` and authoritative `content_status` (`complete`, `partial`, `not_requested`), featuring fair character budget allocation, clean paragraph-boundary truncation, and resume line offsets for partial deliveries.
- Enhanced `pages` parsing to flexibly accept single numbers, number arrays, and range strings (e.g. `"1-3, 5"`); added `focus` filtering based on cached `content_list.json` with graceful fallback to Markdown.
- Strictly ordered inline images by natural document reading order, linked to page selection, bound markdown captions, and eliminated rigid image quotas.
- Re-architected model output and tool descriptions to strict Plain Text English with zero emoji, eliminating hallucinated guidance references to deprecated fields.
- Decoupled document presentation, outline (TOC) extraction, character budget allocation, and prose formatting from `MinerUService` into dedicated `src/service/result-presenter.ts`.
- Consolidated shared HTTP request pipelines, timeout management, error body diagnostics, and retry policies into `src/providers/http-client.ts`, eliminating duplicate logic across official and self-hosted providers.
- Upgraded `self-hosted-legacy-v2` multipart streaming to Node 22 native `FormData` and `openAsBlob`, removing third-party `form-data` package dependency.
- Replaced hand-rolled streaming JSON parser in `safe-zip` with standard V8 `JSON.parse`, and standardized delay timers across all modules using `node:timers/promises`.
- Adopted scoped locking (`withLock`) across mutating storage operations (`clearCache`, `commitTransaction`, `quarantine`) with contention backoff, eliminating startup lifetime lock holding to allow concurrent multi-process initialization.
- Eliminated self-inflicted read-only (`0o400`/`0o500`) permission cycles in `result-repository`, streamlining cache cleanup and quarantine deletions.
- Modernized single-process storage lock (`ProcessLock`) to use atomic file creation (`flag: 'wx'`) with cross-platform dead PID reclamation, retiring abstract Unix sockets and Windows named pipes.

### Removed

- Removed `mineru_health` from the model-facing tool surface, keeping it strictly as an internal loopback RPC probe for the Web GUI.
- Removed obsolete batch coordination (`batch-coordinator.ts`, `batchViewSchema`) in favor of unified `ResultView`.

## 0.0.7

### Changed

- Set the minimum supported DeepSeek Harness baseline to `>=0.1.2-rc.1` and adopted an RC-only support policy, declaring compatibility exclusively for Release Candidate and stable releases of DSH while dropping legacy alpha testbed branches.
- Unified all `@deepseek-ai/dsh-*` devDependencies and peerDependencies to `^0.1.2-rc.1`, aligned Cordis packages (`@deepseek-ai/cordis@^4.0.2`, `cordis-plugin-include@^1.0.7`, `cordis-plugin-loader@^1.0.3`, `schemastery@^3.18.2`), and declared `engines.dsh: ">=0.1.2-rc.1"`.
- Removed the misleading `settings.plugin.item` branch in the browser client and standardized on a dedicated top-level `settings.section` for comprehensive Provider configuration, credential management, and storage maintenance.

### Added

- Added `isConcurrencySafe: () => true` to all model-facing tools (`mineru_health`, `mineru_parse_document`, and `mineru_submit_parse_job`) so parallel tool calls and multi-document parsing within a single turn can execute concurrently in the DSH agent loop without serial blocking.
- Added structured `output.presentationMeta` to `mineru_health`, `mineru_parse_document`, and `mineru_submit_parse_job` for clean session event metadata persistence and decoupled tool-card presentation.

### Fixed

- Enhanced existing-shell GUI verification script (`verify-current-gui.mjs`) with resilience against unhandled core shell errors during web test harness runs.

## 0.0.6

### Changed

- New installations now provision independent self-hosted legacy v2 and official v4 Provider profiles, while existing single-Provider settings drafts are completed without overwriting their configured values.
- Expanded peer compatibility for the current DSH 0.1.2 alpha packages, Cordis 4.0.2, and Schemastery 3.18.2.

### Fixed

- Provider switching now changes only the active profile instead of destructively converting and resetting the current Provider configuration.
- Provider settings schemas now use literal type discriminants, preventing fields from leaking between self-hosted and official Provider records.
- Namespaced loopback RPC error codes and extended the existing-shell GUI verifier to cover lossless multi-Provider switching and current credential Remote payloads.

## 0.0.5

### Changed

- Aligned package exports, host/client TypeScript project references, `lib/types` declarations, tsdown faces, CSS Modules transformation, Node/pnpm constraints, and bundle/watch scripts with the DeepSeek Harness internal package conventions.
- Migrated the browser plugin to contribute through `settings.plugin.item`, with a compatibility fallback to `settings.section` for older Harness clients.

### Fixed

- Restored the MinerU settings page on the DSH 0.1.2 client architecture by removing obsolete/static client graph edges, using the Cordis client context, and registering the current Remote credentials dependency.
- Migrated API-key status and writes from the removed `connection.api.credentials` facade to `remote.credentials`.
- Updated the existing-shell GUI verifier for authenticated Web startup, versioned application batches, current combo URLs, and isolated redacted credential Remote mocks.
- Removed the obsolete BetterLocale bridge and the local facade for the deleted Client Runtime package.

## 0.0.4

### Added

- MinerU API keys can now be stored and managed through the DSH credentials service while configuration retains only credential references.

### Fixed

- Official v4 health checks now recognize MinerU's current `-60012` missing-task probe sentinel while continuing to reject unrelated business errors.
- Persisted user settings are resolved before the storage root is fixed, preserving Provider and parsing configuration across rebuilds, reinstalls, upgrades, and process reloads.
- Configuration saves can no longer report success after changing only in-memory state; every successful save now completes through the settings persistence scope.

## 0.0.3

### Changed

- Async parsing now registers native DSH `mineru-N` background jobs with owner isolation, completion delivery, `job_output`, and `job_kill`; plugin `mj_` session Jobs were removed.
- Synchronous parsing returns immutable results directly without creating a Job. `mineru_get_parse_status` and `mineru_get_parse_result` were removed in favor of generic DSH job controls.
- The default cache root is now `$DSH_HOME/cache/pdf-mineru`; existing `$DSH_HOME/dsh-pdf-mineru/v1` data is not migrated automatically.
- Shared operation shutdown now waits for background provider runners before the storage process lock is released.

### Added

- Multi-file document parsing support across tools and provider adapters.
- GitHub Actions workflow for automated npm publishing on tagged releases.
- Bounded, abort-aware retries for idempotent Provider GET operations and official presigned PUT uploads.
- Retry-After handling, exponential backoff with jitter, live retry settings, and typed structured diagnostics.
- An opt-in official v4 smoke command that executes the built `mineru_parse_document` tool chain.
- Loopback storage statistics, read-only integrity scanning, bounded quarantine management, and fail-closed GC preview.
- Storage operations in the settings UI with dry-run cleanup and explicit deletion confirmation.
- A preview-first, confirmation-gated cache clear operation that evicts all safely scanned published results while no SharedOperation or storage reader is active.

### Notes

- Published result inspection now has a strict non-mutating path and rejects symlinked or undeclared tree entries.
- The GUI verifier injects the current workspace bundle into an isolated existing-shell boot graph and covers desktop/mobile maintenance workflows.
- CSS module names always start with a valid identifier prefix.

### Security

- Official batch-allocation POST and self-hosted multipart POST are never automatically retried.
- Retry diagnostics no longer carry free-form upstream error strings, URLs, headers, bodies, credentials, or local paths.
- Quarantine isolation accepts only complete staging-operation or content-addressed result directories.
- Maintenance scans read manifests with bounded limits and no longer depend on plugin Job references.
- Destructive maintenance remains loopback-only and confirmation-gated. GC remains preview-only; explicit cache clearing fails closed for active SharedOperations, storage readers, incomplete scans, and unsafe result trees.

No canonical request, CacheKey, ProviderJobRef, or result manifest schema version changed.

## 0.0.1

- Initial npm release with provider-independent tools, self-hosted legacy v2 and official v4 adapters, session Jobs, immutable global results, request coalescing, restart recovery, safe ZIP extraction, and Provider-aware settings.