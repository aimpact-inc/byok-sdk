---
schemaVersion: archcontext.adr/v1
title: Google connectors share one account connection
decidedAt: 2026-12-11
appliesTo:
  - capability.sdk.sdk-root
  - capability.desktop.desktop-bot-app
---

# ADR-0075 Google connectors share one account connection

[Issue #3058](https://github.com/aimpact-inc/byok-sdk/issues/3058) · Owner decision 2026-12-11

## Account and credential custody

Each desktop product connects one Google account. The build supplies public OAuth client configuration from its own Google Cloud project. Desktop sign-in opens the default browser and uses a loopback callback on a random port with PKCE S256 and state. The limited-input client supports device-code sign-in on another device.

The tool-auth rule permits direct OAuth here because Drive has no CLI login an ordinary user can run with the app's own OAuth registration. Google's CLI requires users to set up their own Cloud project and OAuth client and has no device-code login. The app cannot ship rclone's embedded client as its own. The rule's custody invariant still applies. The Host stores one refresh credential per product in the OS credential store and keeps the access token in memory. The app connects directly to Google. Google remains the revocation authority in the user's Google account. Disconnect revokes the grant at Google, then deletes the local credential and connector metadata.

## Consent and service access

An installed app requests consent again when adding a service. The request includes the union of the service scopes already granted and the new service scopes, plus `openid email` for the signed-in identity. Google lets users untick individual scopes on the consent screen. The Host records the scopes Google returned and grants a service access only while the account is connected and that service's scope is present.

| Service | Scope | Delivery |
| --- | --- | --- |
| Drive | `https://www.googleapis.com/auth/drive.file` | Host core in #3058 |
| Gmail | `https://www.googleapis.com/auth/gmail.send` | Later |
| Calendar | `https://www.googleapis.com/auth/calendar.app.created` | Later |

`drive.file` is the only Drive scope. The connector works with the files and folders it creates. Google classifies `drive.file` as non-sensitive. The downstream registers and verifies its own app branding. [Drive authorization scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).

## Artifacts

Users initiate saves. Reports become PDFs from the renderer's print HTML, and report tables become Google Sheets from CSV. Page HTML follows the ADR-0070 page surface. Cards are outside the first release. The Host creates a product Artifacts folder in My Drive, localized as `作品` in Chinese, with one subfolder per Bot. Saving the same Bot, artifact key and kind uploads a revision to the existing file. The Host stores folder IDs and save receipts locally.

**Phase-1 closeout scope ([#3058](https://github.com/aimpact-inc/byok-sdk/issues/3058) / [#3062](https://github.com/aimpact-inc/byok-sdk/issues/3062), 2026-12-15):** Phase 1 shipped report PDF and report table saves in `SaveMenu`; UI cloud-save triggers for web page artifacts and Google Drive `page_html` remain deferred alongside Gmail and Calendar.

A later Bot tool provides save only. Each Bot starts with its Google Drive switch off and can save only after the owner enables the switch for that Bot. Autonomous connector switch behavior across OneDrive, Notion, Feishu, DingTalk, and Outlook is defined in [ADR-0087](./ADR-0087-connector-switches-act-by-themselves.md).
