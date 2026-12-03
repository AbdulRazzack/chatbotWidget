# VETTING chatbot token service (C# Azure Function)

This is the only back-end code the chatbot needs. It replaces `server/token-server.js` for staging
and live. It runs as two HTTP functions in an Azure Function App (.NET isolated worker).

| Endpoint | What it does |
|---|---|
| `POST /api/token` | Called by the chat widget when a chat opens. Swaps a Copilot Studio **Direct Line secret** (kept here, never in the browser) for a short-lived chat token. It also picks the **public, client or candidate** chatbot from the visitor's portal login. |
| `GET /api/health` | Shows whether the settings are complete: setting names only, never values. |

## What it does and does not do with logins

- **No login** (public website, referees): public chatbot.
- **Portal login**: the widget sends the portal's `accessToken` (from localStorage). The function
  checks its signature and expiry, reads **only** the `LoginRole` claim and picks the chatbot:

  | `LoginRole` | Chatbot |
  |---|---|
  | `Candidate` | Candidate |
  | any other role (`Standard User`, `Customer Admin`, `Read Only User`, `System Admin`, …) | Client |

  The candidate role names can be changed with `CANDIDATE_ROLES`.
- **Invalid or expired token**: refused with `401`. The widget shows "couldn't connect".

**No candidate or client data reaches the chatbot.** The function passes nothing to Copilot Studio
except which chatbot to use. The login token, email and other claims are never forwarded, and each
chat gets a random user id. The agents can't look anyone up because no connector to the platform or
to HubSpot records is enabled for them. This keeps the login check ready for later without opening
any data access.

## Settings (Function App → Settings → Environment variables)

| Setting | Required | Value |
|---|---|---|
| `ALLOWED_ORIGINS` | Yes | `https://vetting.ipedge.net,https://staging.vetting.com` (comma-separated, no trailing slash) |
| `DIRECTLINE_SECRET_PUBLIC` | Yes | Copilot Studio → Public agent → Settings → Security → Web channel security → Secret 1 |
| `DIRECTLINE_SECRET_CLIENT` | Yes | Same, for the Client agent |
| `DIRECTLINE_SECRET_CANDIDATE` | Yes | Same, for the Candidate agent |
| `PORTAL_SIGNING_KEY` | One of these three | The shared key the portal signs `accessToken` with (HS256/384/512). Usually the same value as the portal API's JWT key setting |
| `PORTAL_PUBLIC_KEY` | One of these three | The portal's public key or certificate in PEM format (RS/PS/ES algorithms). Line breaks can be written as `\n` |
| `PORTAL_JWKS_URL` | One of these three | The portal's public-key (JWKS) URL, if it publishes one |
| `PORTAL_SIGNING_KEY_BASE64` | No | `true` if `PORTAL_SIGNING_KEY` is stored base64-encoded. Default `false` (key used as UTF-8 text, as `Encoding.UTF8.GetBytes(key)`) |
| `PORTAL_ISSUER` | Yes | The token's `iss` value |
| `PORTAL_AUDIENCE` | Yes | The token's `aud` value |
| `PORTAL_ROLE_CLAIM` | No | Claim holding the role. Default `LoginRole` |
| `CANDIDATE_ROLES` | No | Roles that get the candidate chatbot. Default `Candidate`. Every other logged-in role gets the client chatbot |
| `DIRECTLINE_DOMAIN` | No | Default `https://europe.directline.botframework.com/v3/directline` (UK/EU environment) |
| `RATE_LIMIT_PER_MINUTE` | No | New chats allowed per IP address per minute. Default `20` |
| `DEV_TEST_LOGINS` | **Never on staging/live** | `true` accepts fake `dev-token-client` / `dev-token-candidate` logins for local testing |

### Which portal key setting, and the iss/aud values

Log in to the staging portal and run this in the browser console:

```js
const [h, p] = localStorage.accessToken.split(".").slice(0, 2).map(s => JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/"))));
console.log(h.alg, p.iss, p.aud);
```

- `alg` starting with **HS** → set `PORTAL_SIGNING_KEY` to the key the portal's API signs tokens with.
- `alg` starting with **RS, PS or ES** → set `PORTAL_PUBLIC_KEY` (or `PORTAL_JWKS_URL` if the portal publishes one).
- Copy `iss` into `PORTAL_ISSUER` and `aud` into `PORTAL_AUDIENCE`.

### Secrets

Store the three Direct Line secrets and the portal signing key in Key Vault and reference them, e.g.
`@Microsoft.KeyVault(SecretUri=https://<vault>.vault.azure.net/secrets/chatbot-dl-public/)`.

**Leave the Function App's own CORS list (API → CORS) empty.** The function handles CORS itself
using `ALLOWED_ORIGINS`, and the platform setting would override it.

## Deploy

This runs as its own Function App:

1. Create a Function App with runtime stack **.NET 10 Isolated**. Any plan except Linux Consumption,
   which doesn't support .NET 10 (Flex Consumption is the usual serverless choice).
2. Add the settings above.
3. Publish this folder: Visual Studio → Publish, or `func azure functionapp publish <app-name>`.

The routes are `https://<app>.azurewebsites.net/api/token` and `/api/health`.

## Check it works

1. Open `https://<app>.azurewebsites.net/api/health`. Expect `"ok": true` and an empty `problems`
   list. Anything missing is named there.
2. Public chat:
   ```bash
   curl -X POST https://<app>.azurewebsites.net/api/token -H "Origin: https://vetting.ipedge.net"
   ```
   Expect `200` with `"audience":"public"`.
3. Portal chat: log in to staging as a candidate, copy `localStorage.accessToken` from the browser
   console, then:
   ```bash
   curl -X POST https://<app>.azurewebsites.net/api/token \
     -H "Origin: https://staging.vetting.com" -H "Authorization: Bearer <accessToken>"
   ```
   Expect `"audience":"candidate","authenticated":true`. Any other login (e.g. a Customer Admin)
   should give `"client"`.
4. The function logs each issued token as `chatbot=… authenticated=… role=…` (no names, emails or
   tokens). A rejected login is logged with the reason, e.g. an expired token or a wrong key.

## Add the widget to the sites

Host `dist/widget.js` (from `npm run build` in the repo root) somewhere both sites can load it.

**Public website**
```html
<script src="https://<widget-host>/widget.js"
        data-audience="public" data-region="UK"
        data-token-url="https://<app>.azurewebsites.net/api/token" async></script>
```

**Portal** (one tag for both candidates and clients: the login decides which chatbot appears)
```html
<script src="https://<widget-host>/widget.js"
        data-audience="candidate" data-region="UK"
        data-token-url="https://<app>.azurewebsites.net/api/token"
        data-auth-storage-key="accessToken" async></script>
```

`data-auth-storage-key="accessToken"` makes the widget read the login token from localStorage when a
chat opens. `data-audience` only sets the greeting shown while connecting. Referees don't have
`accessToken`, so they get the public chatbot.

## Local run

```bash
cp local.settings.example.json local.settings.json   # fill in the secrets; never commit this file
func start                                            # needs Azure Functions Core Tools v4
```

Then point the widget's dev page at `http://localhost:7071/api/token`. For portal testing without real
tokens, set `DEV_TEST_LOGINS=true`, leave the three `PORTAL_*` key settings empty and add
`http://localhost:5173` to `ALLOWED_ORIGINS`. Localhost is allowed automatically in this mode.
