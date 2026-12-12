# SCIM provisioning

With SCIM, your identity provider creates, updates and deactivates Launchpad accounts and groups. When someone leaves and IT disables them in the IdP, Launchpad disables them within one sync cycle: their browser sessions end, their agents' tokens stop working, and their pending OAuth grants are revoked. You do not wait for them to try to sign in.

Launchpad implements SCIM 2.0 (RFC 7643 and 7644) at `<appUrl>/scim/v2`: Users and Groups with create, read, replace, PATCH and delete, the `attribute eq "value"` filters IdPs use to look people up, and the discovery endpoints (`ServiceProviderConfig`, `ResourceTypes`, `Schemas`). Bulk, sorting and ETags are not supported, and Launchpad says so in `ServiceProviderConfig`.

## Set it up

1. In the portal, open **Admin > Identity provisioning** and create a token. It needs `role_binding.manage` at global scope (platform admins). Copy the token: it starts with `lp_scim_` and is shown once.
2. In your IdP, add SCIM provisioning to the Launchpad application with:
   - **Base URL**: `https://launchpad.example.com/scim/v2` (shown on the page)
   - **Authentication**: bearer token, the token from step 1
3. Map attributes. Launchpad reads `userName`, `externalId`, `active`, `displayName`, `name.givenName`, `name.familyName` and `emails` (the primary or work email; when there is none, a `userName` that is an email). Groups use `displayName`, `externalId` and `members`.
4. Assign the people and groups to push, and start provisioning.

Tokens can be revoked on the same page. Create a second token before revoking the first to rotate without a gap. Changes a token makes appear in the audit log with the actor `scim:<token name>`.

### PingOne

In PingOne, add an outbound **SCIM** provisioning connection. Set the SCIM base URL, choose **OAuth 2 Bearer Token** and paste the token. In the rule, map `userName` to the user's username, `emails[type eq "work"].value` to email and `externalId` to the PingOne user ID, which is also the `sub` of the ID token. Turn on group provisioning for the groups you bind roles to.

### Microsoft Entra ID

In the enterprise application, Provisioning, set mode to **Automatic**, Tenant URL to the base URL and Secret token to the token. Test the connection, keep the default attribute mappings (`userPrincipalName` to `userName`, `objectId` to `externalId`), and set the scope to assigned users and groups. Entra runs a sync cycle about every 40 minutes.

### Okta

In the app's General tab, turn on SCIM provisioning. Under Provisioning, set the SCIM connector base URL, unique identifier field `userName`, supported actions push new users, push profile updates and push groups, and authentication **HTTP Header** with the token. Turn on Create, Update and Deactivate users.

### authentik

Add a **SCIM provider** with the base URL and the token, then add it as a backchannel provider to the Launchpad application. authentik syncs users and groups bound to the application.

## How accounts link

- A person created over SCIM can sign in with OIDC. On their first sign-in Launchpad links the account by `externalId` equal to the ID token's `sub`, or else by email.
- If someone already signed in with OIDC before SCIM was turned on, SCIM adopts that account by email instead of creating a second one.
- The built-in local admin is never touched by SCIM.

## Groups and roles

SCIM groups count exactly like the groups claim in the ID token: a role binding to group `launchpad-platform-team` applies to members pushed over SCIM, even before they first sign in. Changing a group's members in the IdP changes what its members can do on their next request. See [rbac.md](rbac.md).

## Deactivation

When the IdP sends `active: false` (or deletes the user), Launchpad:

- marks the account disabled, so every session and agent token for it is refused at once;
- deletes their browser sessions and revokes their OAuth grants;
- keeps the account, its audit history and what it owns, so records still name who did what.

Setting `active: true` again re-enables the account. People sign in again; agents need new tokens.

## Require SCIM

Once provisioning runs, you can refuse OIDC sign-in for anyone the IdP has not pushed. Set `auth.scimRequired: true` in the chart (env `LAUNCHPAD_SCIM_REQUIRED=true`). Someone who signs in with OIDC but was never provisioned sees `not_provisioned`. The local admin can always sign in, as break-glass access.

Turn this on only after the first full sync, or nobody can sign in with OIDC.

## Audit

Every SCIM change is in the audit log: `scim.user_create`, `scim.user_update`, `scim.user_deactivate`, `scim.user_reactivate`, `scim.user_delete`, `scim.group_create`, `scim.group_update`, `scim.group_delete`, and `scim_token.create` and `scim_token.revoke` for tokens.
