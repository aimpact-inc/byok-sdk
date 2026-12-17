---
schemaVersion: archcontext.adr/v1
title: One Microsoft account for OneDrive and Outlook
decidedAt: 2026-12-11
appliesTo:
  - capability.desktop.desktop-bot-app
---

# ADR-0078 One Microsoft account for OneDrive and Outlook

[Issue #3062](https://github.com/aimpact-inc/byok-sdk/issues/3062) · Owner decision 2026-12-11

## Registration and credential custody

A desktop product supplies one public client ID through `brand.microsoftOAuth.clientId`. In the product's Microsoft Entra registration, select support for organizational and personal Microsoft accounts for the `/common` authority. Add `http://localhost/oauth/callback` under **Mobile and desktop applications** and enable **Allow public client flows** for device-code sign-in. The Host uses PKCE S256 and state in the browser and sends the same client ID in both modes. It binds the callback listener to IPv4 loopback and advertises `localhost` with a kernel-assigned port. Entra ignores the port when matching a `localhost` redirect and matches the path. An HTTP `127.0.0.1` redirect requires editing the manifest and lacks that documented port exception. [Microsoft redirect URI rules](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url#localhost-exceptions) · [Microsoft device-code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code)

The Host reads the account ID and display email from Microsoft Graph `GET /me?$select=id,mail,userPrincipalName` with `User.Read`. The display email is `mail`, or `userPrincipalName` when `mail` is null, which is common for personal accounts. The account ID scopes the product's saved artifact mappings. The OS credential store holds the refresh token, and process memory holds the access token. The Host replaces a rotated refresh token when Microsoft returns one and retains the stored value otherwise. `invalid_grant` marks the connection expired. [Get user](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0) · [Microsoft refresh flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow#refresh-the-access-token)

Microsoft provides no per-app token-revocation endpoint for this disconnect flow. Disconnect deletes the local credential, account metadata, artifact mappings and Bot switches. The Settings row will link to the [personal Microsoft account permissions page](https://account.live.com/consent/Manage) or [My Apps](https://myapps.microsoft.com/) for work and school accounts. The user can remove the app's consent there. [Microsoft My Apps permissions](https://support.microsoft.com/en-gb/accounts-billing/work-school/edit-or-revoke-application-permissions-in-the-my-apps-portal)

## Consent and service access

The base scopes are `openid email offline_access User.Read`. Adding a service requests consent for the union of the recorded and newly requested service scopes. The Host uses the scopes Microsoft returns to decide each service's access. Microsoft lists delegated `Files.ReadWrite.AppFolder` as preview. [Microsoft Graph permissions reference](https://learn.microsoft.com/en-us/graph/permissions-reference)

| Service | Delegated scopes | Host capability |
| --- | --- | --- |
| OneDrive | `Files.ReadWrite.AppFolder` | Save artifacts in the app folder |
| Outlook | `Mail.ReadWrite Calendars.Read` | Create drafts and read the default calendar over a time range |

Outlook drafts use `POST /me/messages` and the agenda uses `GET /me/calendarView`. The connector has no `Mail.Send` grant or send operation. The Host keeps Outlook calls internal for the future Bot tools. The per-Bot OneDrive and Outlook switches default to off. [Create a draft](https://learn.microsoft.com/en-us/graph/api/user-post-messages?view=graph-rest-1.0) · [List calendar view](https://learn.microsoft.com/en-us/graph/api/calendar-list-calendarview?view=graph-rest-1.0)

## OneDrive artifacts

Graph provisions `Apps/<app name>` at `/me/drive/special/approot`. The Host creates one folder per Bot using its display name. OneDrive can add a suffix when the name is already taken. Reports use the existing print-to-PDF renderer, report tables become UTF-8 CSV, and page exports are standalone HTML. The saved receipt maps the Bot, artifact key and kind to a OneDrive item ID. Later saves replace the contents of that item. A missing item triggers a new upload and replaces the receipt. Files over 4 MiB use a Graph upload session with preauthenticated byte-range requests. [OneDrive app folder](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder) · [Graph upload sessions](https://learn.microsoft.com/en-us/graph/api/driveitem-createuploadsession?view=graph-rest-1.0)

**Phase-1 closeout scope ([#3058](https://github.com/aimpact-inc/byok-sdk/issues/3058) / [#3062](https://github.com/aimpact-inc/byok-sdk/issues/3062), 2026-12-15):** Phase 1 shipped report PDF and report table saves in `SaveMenu` plus the Host `onedrive.save` `page_html` handler; UI cloud-save triggers for web page artifacts remain deferred alongside Gmail and Calendar.

Browser links use the existing exact HTTPS origin policy. The Microsoft brand configuration adds common OneDrive, Outlook, sign-in and app-permission origins. A brand serving Microsoft 365 work or school accounts must add its tenant's exact OneDrive for Business origin, such as `https://contoso-my.sharepoint.com`, to `externalOrigins`.

Both connectors use the unreleased Host store schema 17 and bridge version 31. OneDrive report auto-save (`onedrive.pending`) and the Host-reserved Outlook Bot toolset (`byok-desktop-outlook`, drafts and agenda only) are defined in [ADR-0087](./ADR-0087-connector-switches-act-by-themselves.md).
