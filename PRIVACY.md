# Privacy and security notes

This repository is a browser extension source package. The published v0.9.1 files were inspected for embedded personal credentials and account data before packaging.

## What is not included

- No browser cookie values or saved browser sessions.
- No account password, access token, CSRF token value, email address, or personal account identifier embedded in the source files.
- No Chrome/Edge profile, exported queue backup, browsing history, or local storage database.

## How the extension uses the active Fab session

The extension only runs on `fab.com` / `www.fab.com`. To operate on the user's current account, it makes requests to the Fab website using the browser's existing authenticated session (`credentials: include`). It reads the CSRF token exposed by the Fab page/cookie and sends it as a request header to Fab. The token value is obtained at runtime; it is not included in this repository or persisted by the extension as a credential.

A static review of this package found no requests to third-party telemetry or data-collection servers. This statement applies to the exact source version in this archive and is not a guarantee about modified or repackaged copies.

## Local browser data

The extension stores queue state, product metadata, progress, panel position, and activity history in the Fab site's `localStorage`. An exported JSON backup may contain product titles, listing IDs, URLs, and activity details. Review it before sharing it publicly.

## Before opening an issue

Never attach cookies, `Authorization` headers, CSRF values, passwords, browser profile folders, HAR/network exports, or unreviewed backup JSON files. Redact account and personal information from screenshots and logs.

## Platform terms

The acquisition flow uses internal Fab site endpoints that are not documented as a public bulk-acquisition API. This privacy review does not imply that automated acquisition is authorized by Fab/Epic, and it does not remove the possibility of account restrictions. Review the current platform terms before using that feature.
