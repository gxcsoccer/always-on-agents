# Identity linking in the account and channel settings

The signed-in member starts in the selected workspace. The browser uses its existing host session cookie. All POSTs use JSON, the console origin and `X-AOA-Web: 1`. All routes below are private and return uncached results. The final confirmation uses the [approved sharing disclosure](person-identity.md).

| Console action | Request | Success |
| --- | --- | --- |
| Link a chat account | POST `/v1/web/agents/{workspace}/identity/oauth/start` with `{}` | `{ok:true, authorize_url, expires_at}`. Navigate the top-level browser to this URL. Expiry is in Unix milliseconds. A new start replaces this member’s earlier attempt. With multiple configured installations, the channel setup flow may specify its selected `installation` in the POST body. |
| Return from Feishu | GET `/v1/identity/feishu/oauth/callback` | HTTP 303 to the same console’s `/a/{workspace}/settings/account?identity_attempt={attempt}`. The opaque attempt identifies a pending confirmation in the original session. |
| Show the confirmation | GET `/v1/web/agents/{workspace}/identity/oauth/confirmation?attempt={attempt}` | `{ok:true,state:"confirmation",web_account,chat_account,channel:"feishu",scope:["authorizations","workflows"],private_history:false}`. Display the two recognizable accounts and what linking shares before enabling the confirmation button. |
| Confirm | POST `/v1/web/agents/{workspace}/identity/oauth/confirm` with `{"attempt":"…"}` | `{ok:true,state:"linked"}`. Refresh the existing identity status. Leaving the page without confirming grants no access. |
| Copy the redirect URL in channel settings | GET `/v1/web/agents/{workspace}/identity/oauth/config` as a workspace owner | `{redirect_uri}`. Display and copy the returned value verbatim. |

A failed confirmation returns `{error,message,restart_url}`. The callback itself displays a minimal page with the corresponding sentence and a link back to settings. The console can reuse the provided message. Use `expired` (410), `session` (403), `organization` (403), `conflict` (409) and `not_ready` (503). An unavailable installation, missing trusted organization, absent key ring or unavailable provider can yield `not_ready`. An unauthenticated request to the member API gets the ordinary console 401.

The provider’s organization is pinned from an authenticated app event. Existing verified directory origins or an already proven pairing can seed a single unambiguous organization. Conflicting evidence disables the OAuth installation until it is registered again and receives a fresh verified event. A browser cannot set the organization. The tenant-information API is a separate possible source and requires additional app permission.
