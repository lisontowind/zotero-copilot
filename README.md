# Zotero Copilot

Zotero Copilot is a plugin for Zotero 8–10 that adds a chat sidebar to Zotero for asking questions about your library items, PDF attachments, and extracted Markdown context.

## Features

- Copilot in Zotero’s existing right-hand pane in the library and tabbed PDF reader
- Local SQLite history for independent chats and a reading conversation for each Zotero item
- Context ingestion from dragged Zotero items, active PDF attachments, and MinerU Markdown results
- Configurable model providers, models, system prompts, and auto-title model
- Markdown and formula rendering in the sidebar
- GitHub Actions release workflow that builds and publishes tagged releases

## MinerU result selection

MinerU results are matched to their source PDF through Related Items, including standalone PDFs and attachments moved to another parent. When adding a whole library item, Copilot uses the first PDF with a linked result, or the first PDF if none has one. Multiple results linked to the same PDF use the highest attachment ID.

Older unlinked results are reused only when there is one PDF and one parse attachment with no link to another PDF. Items without PDFs can use a unique unlinked parse attachment. Ambiguous results are not guessed. HTML results still read companion Markdown or embedded Markdown source.

Copilot prepares queued PDFs and article summaries when you send a message. If the turn needs a PDF upload to MinerU, one confirmation covers all uploads for that turn. Canceling skips uploads, and regular PDF sources can still use Zotero's local full text.

## Chat context and recovery

Select **Copilot** in the right-hand sidebar. When the Copilot page is open, it follows you between the library and tabbed PDFs. Drag library items or PDF attachments into the chat input to add them as context.

Use **阅读笔记** to follow the selected library item or the open PDF. Attachments under the same bibliographic item share a conversation. The current document is offered as a removable source. **独立会话** keeps a separate list of chats for general or cross-document questions.

A new conversation enters history after its first message is saved. Deleting the only message also removes the empty conversation.

Open **管理笔记** to search, open, locate, or delete reading conversations. Its **原条目不可用** filter includes conversations whose Zotero item is missing or in the trash. Those conversations can still be opened. A restored item with the same key reconnects to its conversation.

By default, the plugin keeps `zotero-copilot.sqlite` and automatic restore backups in the `zotero-copilot` subfolder of the Zotero data directory. On upgrade, an earlier default database in the data directory moves into the subfolder. **Copilot Settings → 对话存储** shows the file path and lets you open or change its folder. A new location receives a copy of the current database, with the original retained. Choosing a folder that already contains a database opens its history after confirmation.

On first use, the plugin imports locally available legacy attachments into independent chats and leaves the original attachments in the library. New Copilot data is local. **管理笔记** also provides full JSON backup and restore. Restore replaces Copilot history after writing a recovery copy next to the active database.

Outbound message context has a shared limit of 120,000 serialized JSON characters across the system prompt, retained conversation, and source excerpts. This is a character limit rather than a model-specific token count. The newest question stays intact; oversized history is removed by complete turns. Source excerpts use the remaining space, newest first, and identical snapshots of the same source are included once. The sidebar reports when history or excerpts are trimmed. Request budgeting does not modify saved conversations or source snapshots.

An oversized current question or tool result produces an explicit error before an oversized request is sent. Tool-call turns remain intact. Failed saves and stopped requests restore the composer; partial answers stay available when a connection fails. Automatic titles run in the background and update only the title, preserving later messages and manual renames.

## Requirements

- Zotero `8.0` to `10.0.*`

Version `0.3.32` supports Zotero 10's multiple collection selection through the plural library-selection API, with a fallback for Zotero 8 and 9. Library searches use the library of the selected items, or the selected collection rows when no items are selected. When the selection spans multiple libraries, select items or collections from one library before searching.

## Installation

1. Download the latest `.xpi` from the GitHub Releases page.
2. In Zotero, open `Tools -> Plugins`.
3. Use `Install Add-on From File...` and select the downloaded `.xpi`.

The plugin update metadata is published through [`updates.json`](./updates.json).

## Development

### Checks

With Node.js 20 or newer, run:

```powershell
node scripts/check.js
```

This checks JavaScript syntax and runs the MinerU reader, Markdown copy, chat runtime, and model picker regressions. The chat checks cover Zotero 8–10 library selection, save failures, cancellation, late responses, background titles, context budgets, and stream boundaries without making network requests. Branch pushes and pull requests run these checks and build the XPI; tagged releases run the checks before packaging and publishing.

### Build

Use the PowerShell build script from the repository root:

```powershell
pwsh -File .\build.ps1
```

This creates a validated XPI in `dist/`.

### Release

Tagged releases are published through GitHub Actions.

1. Ensure `manifest.json` contains the intended version.
2. Commit changes to `main`.
3. Push a matching tag such as `v0.3.32`.

The workflow in [`.github/workflows/release.yml`](./.github/workflows/release.yml) will:

- build the XPI
- publish a GitHub Release asset
- update `updates.json` using the add-on ID and compatibility range from `manifest.json`

## Repository

- Homepage: <https://github.com/lisontowind/zotero-copilot>
- Add-on ID: `zotero-copilot@example.com`

## License

MIT. See [LICENSE](./LICENSE).
