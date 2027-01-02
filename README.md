# PackForAI MCP server

[![ibrtokmecheng/packforai-mcp MCP server](https://glama.ai/mcp/servers/ibrtokmecheng/packforai-mcp/badges/score.svg)](https://glama.ai/mcp/servers/ibrtokmecheng/packforai-mcp)

Convert **PDF, DOCX, PPTX, XLSX, CSV and JSON** into clean, compact, AI-ready Markdown, directly inside Claude, Cursor and any other MCP client. Powered by [PackForAI](https://packforai.com).

Instead of pasting a messy PDF into your AI (broken text, lost tables, wasted tokens), ask your assistant to convert it first: it returns Markdown with a token comparison so you can see whether the output is larger or smaller.

## What you need

- **Node.js 18+**
- A **PackForAI API key**. Every plan includes API access, the free plan too (3 conversions a day, files up to 10 MB). Create a key at [packforai.com/account](https://packforai.com/account) after signing in.

## Install

The server runs via `npx`, so there is nothing to install globally. Add it to your MCP client's config.

### Claude Desktop

Edit `claude_desktop_config.json` (Settings → Developer → Edit Config) and add:

```json
{
  "mcpServers": {
    "packforai": {
      "command": "npx",
      "args": ["-y", "packforai-mcp"],
      "env": { "PACKFORAI_API_KEY": "your_key_here" }
    }
  }
}
```

Restart Claude Desktop.

### Cursor

This repository is also a Cursor plugin (`.cursor-plugin/plugin.json` and `mcp.json`): install it as a plugin and set `PACKFORAI_API_KEY` in the plugin's configuration. Or add the server to your MCP config by hand:

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "packforai": {
      "command": "npx",
      "args": ["-y", "packforai-mcp"],
      "env": { "PACKFORAI_API_KEY": "your_key_here" }
    }
  }
}
```

## Usage

Once connected, just ask your assistant, for example:

- "Convert `~/Downloads/Q4-report.pdf` to clean Markdown."
- "Fetch `https://example.com/spec.docx` and give me the AI-ready version."
- "Convert this scanned PDF with OCR: `/path/to/scan.pdf`."

### Tool

**`convert_document`**

| Param | Type | Description |
|-------|------|-------------|
| `path` | string | Absolute path to a local PDF, DOCX, PPTX, XLSX, CSV or JSON file. See [Security](#security) for what is refused. |
| `url` | string | Public `https://` URL of a document to fetch and convert. See [Security](#security) for what is refused. |
| `ocr` | boolean | Force OCR for scanned / image-only PDFs (paid plans: Pro, Scale, Day Pass). Default `false`. |
| `full` | boolean | Return the full `document.md` (e.g. complete spreadsheet tables) instead of the compact version. Default `false`. |

Provide either `path` or `url`. Returns the Markdown plus a token comparison.

## Config

- `PACKFORAI_API_KEY` (required) — your PackForAI API key.
- `PACKFORAI_BASE_URL` (optional) — override the API base (defaults to `https://packforai.com/api/v1`).
- `PACKFORAI_ALLOWED_DIRS` (optional) — limit `path` to these folders. See [Security](#security).

## Security

This server runs on your computer with your permissions. When your assistant calls `convert_document`, the file at `path`, or the document downloaded from `url`, is **uploaded to PackForAI** for conversion, and the resulting Markdown goes back to your assistant. Don't convert documents you are not willing to send to PackForAI.

An assistant can be misled by instructions hidden in a page or document it reads. To limit what such instructions could reach through this tool, the server checks each input first and uploads nothing if a check fails.

**Local files (`path`)**

- Only `.pdf`, `.docx`, `.pptx`, `.xlsx`, `.csv` and `.json` files, up to 50 MB (your plan's own limits still apply).
- Only regular files. Symbolic links are followed first, and the checks apply to the real file.
- Hidden files, and files inside hidden folders (names starting with a dot, such as `~/.aws`), are refused.
- Files in the folders where apps keep their data are refused: `~/Library` on macOS and `AppData` in your Windows user folder. Three folders inside them stay readable, because ordinary documents live there: `~/Library/Mobile Documents` (iCloud Drive, including the iCloud folders of individual apps), `~/Library/CloudStorage` (other cloud drives) and `AppData\Local\Temp` (the Windows temporary folder).
- On Windows, network paths such as `\\server\share\report.pdf` are refused. Use a mapped drive letter or a local copy.
- To limit the tool to certain folders, set `PACKFORAI_ALLOWED_DIRS` to a list of absolute folders, separated by `:` on macOS and Linux or `;` on Windows (`~` is not expanded). Files outside them are refused.
- Hidden and app data folders stay refused inside the folders you list. If you list your home folder, `~/.aws` is still refused. To allow such a folder, list that folder itself, and list your document folders too, because only listed folders can be read.

```json
"env": {
  "PACKFORAI_API_KEY": "your_key_here",
  "PACKFORAI_ALLOWED_DIRS": "/Users/you/Documents:/Users/you/Downloads"
}
```

**How names are checked**

- Before a file is judged, each folder and file name on its real path is replaced by the name its own folder lists for it. The rules above apply to that path, and that path is the one that is opened. The home folder and the folders in `PACKFORAI_ALLOWED_DIRS` are treated the same way.
- The file name in the result is the listed one. If you pass `REPORT.PDF` and the folder lists `report.pdf`, the result says `report.pdf`.
- If a name opens something that its folder does not list under any name, the file is refused.
- A name also counts as hidden when its dot comes after characters that are not shown (such as a byte order mark or a zero-width non-joiner), or when it starts with the character U+F029, which macOS takes for a dot on exFAT disks.
- The app data folder is also recognised when its name, or the name of a folder above it, is written in another letter case, with characters that are not shown, or followed by a private-use character from U+F000 to U+F0FF.
- On a macOS volume that tells upper and lower case apart, a folder in the home folder whose name differs from `Library` only in letter case (such as `library`) therefore counts as app data. To read from it, list that folder in `PACKFORAI_ALLOWED_DIRS`, and list your document folders there too.
- A folder in `PACKFORAI_ALLOWED_DIRS` whose path cannot be matched with what its folders list allows nothing.
- On macOS and Windows, if the home folder cannot be checked (for example, a folder above it does not let you pass through, or the disk returns an error), local files are refused with the message that the home folder could not be found.
- If a folder on the way cannot be listed (you may pass through it but not see its contents), the names in it are taken as they were given, and the rules apply to them as written.

We tested these name checks on macOS 27 with APFS, HFS+, exFAT and FAT32 disk images; those trials are not part of the automated tests. The automated tests run on Linux, macOS and Windows with Node.js 18, 20, 22 and 24, on machines hosted by GitHub; not every test runs on every system. On Linux and Windows we did not test exFAT, FAT32 or any disk format other than the one on GitHub's machines. We did not test network disks on any system.

**URLs (`url`)**

- Only `https://`, without a user name or password in the URL.
- Only public internet addresses. Local, private-network and other reserved addresses are refused, including names that resolve to them. The check applies to the address the connection actually uses.
- At most 3 redirects, each checked in the same way, with a limit of 50 MB and 2 minutes.

These checks reduce the risk; they do not remove it. A sensitive document with an allowed file type in an ordinary folder can still be converted, so review tool calls before you approve them, and set `PACKFORAI_ALLOWED_DIRS` if you want a tighter limit.

## Links

- Website: [packforai.com](https://packforai.com)
- API docs: [packforai.com/docs](https://packforai.com/docs)

## License

MIT
