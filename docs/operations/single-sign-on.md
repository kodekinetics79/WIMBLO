# Single sign-on

Each workspace can let its people sign in with their work account through OpenID Connect (Google Workspace, Microsoft Entra ID, Okta, or another provider that returns a verified email). It uses the authorization code flow with PKCE.

## Before you start

- The server must have `APP_ORIGIN`, the control database and the two-step secret key (the same key that protects two-step secrets also encrypts provider client secrets). If any is missing, single sign-on is not offered.
- The function switch `core.sso` ("Single sign-on") must be on for the workspace.
- Only a workspace owner can set it up, and the owner is asked to sign in again if their sign-in is not recent.
- Each workspace has its own redirect address, `<APP_ORIGIN>/api/auth/sso/callback/<workspace id>`. The settings screen shows it; copy it exactly. Never register it with a wildcard: an answer sent to another workspace's address is refused.

## Set it up

1. In **Workspace settings**, open **Single sign-on** and choose your provider.
2. Register Wimblo at the provider:
   - **Google Workspace**: Google Cloud console, APIs and Services, Credentials, OAuth client ID of type Web application. Issuer `https://accounts.google.com`.
   - **Microsoft Entra ID**: App registrations, single tenant, a Web redirect URI, a client secret. Under Token configuration add the optional ID token claims `email` and `xms_edov`. Issuer `https://login.microsoftonline.com/<tenant-id>/v2.0`.
   - **Okta**: an app integration of type OIDC, Web Application. Assign the people who should sign in. Issuer is your Okta address.
3. Enter the issuer, client ID and client secret, then **Save provider details**.
4. Add your email domain and publish the DNS record shown: a TXT record at `_wimblo.<domain>` with the value `wimblo-verification=<token>`. Choose **Verify**. Public mail domains are refused, and one domain can be verified by one workspace only.
5. Choose **Test sign-in**. It goes to the provider and back without changing who is signed in.
6. Choose **Turn single sign-on on**. Changing the provider details, or removing the last verified domain, turns it off until you test again.

## Who can sign in

- Signing in never creates an account. A person needs an active Wimblo account and membership in the workspace (invite them first).
- The provider must say the email is verified, and its domain must be verified by the workspace. An account is never linked on an unverified email. After the first sign-in the account is linked to the provider's subject identifier; an owner can unlink it.
- Wimblo's two-step verification still applies after the provider. A person without it is asked to set it up.
- A session started with single sign-on belongs to that one workspace. To use another workspace, sign out and sign in there.
- Actions that need a recent sign-in use the provider's `auth_time`. Some providers (Google among them) do not send it; a person who had turned two-step verification off is then asked to set it up again at single sign-on.
- When such an action asks someone to confirm it's them, the dialog offers single sign-on in a new tab, so what they typed stays where it is; where the workspace requires single sign-on, that is the only way offered. The new tab goes to the provider, and the person enters their authenticator code back on the first page. The age check itself is the same as for a password.

## Requiring it, and break-glass

**Require single sign-on** stops password sign-in for members whose address is on a verified domain and signs them out. Owners keep password and two-step sign-in, so a provider outage or a wrong setting cannot lock the workspace out. Turn requiring off, or single sign-on off, from the same screen.

Removing or suspending a member ends their sessions. Turning single sign-on off, removing the provider or unlinking an account ends the sessions it started and cancels sign-ins still waiting for their two-step code. Removing someone only at the provider stops new sign-ins; also suspend them in Wimblo to end a session that is already open.

## Backup and restore

The provider settings, domain claims and account links live in the control plane with memberships. A workspace backup does not contain them and restoring a workspace does not change them. A full database restore includes them; if the encryption key is different after a restore, enter the client secret again and repeat the test.
