# Managed skills

Design proposal · 17 December 2026 · [Try recursive grants in the interactive example](./prototype.html)

One Skills connection holds a library. The owner can grant a client **Read** or **Edit** on any folder, including the library root. A grant covers the folder, all its skills and its entire subtree, including future additions. Each agent discovers descriptions and reads a complete `SKILL.md` on demand. No agent-side sync or cache is required.

## Set up a customer workspace

1. Create a Skills connection named **Library**. In the web app, use **New folder** to build the tree below. A folder needs no separate connection or credentials.
2. Issue a separate selected-connections API token or MCP authorization per workspace. Include Library in each. That makes the service reachable. Both clients start with **zero visible folders**.
3. In **Library → Skills → Access**, select the X authorization. Grant Read on Personal and Company, and Edit on Customers / Customer X. Leave Customers ungranted. Repeat for Y with its own branch. Verify the effective access before saving.

| Owner's folder tree | X agent | Y agent |
| --- | --- | --- |
| Library | Hidden | Hidden |
| ↳ Personal | Read | Read |
| ↳ Company | Read | Read |
| 　↳ Engineering | Inherited read | Inherited read |
| ↳ Customers | Hidden | Hidden |
| 　↳ Customer X | Edit | Hidden |
| 　　↳ Operations | Inherited edit | Hidden |
| 　↳ Customer Y | Hidden | Edit |

X sees Personal, Company and Customer X as three entry points. Opening Customer X shows Operations. X receives neither the Customers parent nor a hint that Y exists. Adding a child under Customer X shares it with X immediately. Adding Customer Z under Customers keeps it hidden from both clients.

## Recursive grants

**Read** allows listing, searching, reading current instructions and following permitted links. **Edit** includes Read plus skill creation, replacement, rename, permitted moves and soft deletion. Only the signed-in owner can change grants, administer folders, inspect history or restore versions. One library belongs to one Switchboard user.

- **Two checks on every call.** Switchboard must still permit this credential to use the connection. Inside that binding the plugin resolves grants for that exact credential. Neither an unscoped token nor knowing an object ID bypasses folder permissions. Clients cannot issue their own grants. Use limited credentials because full management access outside the plugin is inappropriate for customer isolation.
- **Additive inheritance.** For folder F, find the client's direct grants at F and every ancestor up to the root. Take the strongest mode, ordered Hidden < Read < Edit. No matching grants means Hidden. Each folder and skill appears once. A direct grant on a child never grants access upward or sideways.
- **No direct grant** removes only the assignment at the chosen folder. It does not block inherited access. There are no deny rules in v1. A direct Read under an inherited Edit cannot reduce access. To share all but one branch, grant the intended siblings individually. Never grant Customers when a client should see only one customer.
- **Example of overlap.** Give X Read on Company and Edit on Engineering. X can now change Engineering and its descendants while Y can still only read them. Removing X's Engineering grant returns it to Read. Removing the Company grant first leaves Engineering independently accessible as an entry point. Revoking a branch completely requires removing every covering ancestor grant and every independent grant in the branch.
- **Revocation.** Recalculate from live grants on every call, including reads by ID and retries. Removing the connection from a credential or revoking the credential cuts off the whole library. A newly authorized credential starts empty even when it uses a previous name. Access changes cannot retract instructions already read. Keep workspace credentials and agent contexts separate.

### Changes to the tree

Use immutable, binding-scoped IDs. Never authorize by paths, labels or string prefixes. Treat a missing parent, cycle, disconnected node or invalid grant as an authorization failure.

| Change | Effect |
| --- | --- |
| Create a folder or skill | Inherit immediately from the chosen parent. Show the audience before saving. |
| Rename a folder | Retain direct grants and IDs. Recompute displayed paths. |
| Move a folder | Its direct grants and those on descendants travel with their IDs. Recompute inheritance for the entire subtree from the new ancestors. Reject cycles and cross-library moves. |
| Move a skill | Use the destination's grants. A client must have Edit at both ends and may only move between folders with identical effective audiences and modes. The owner handles changes of audience. |
| Restore a skill | Use the current folder by default. Restoring an older location requires an explicit destination choice. Never restore historic grants. |
| Delete a folder | Require an empty non-root folder, including no tombstones. Remove its direct grants atomically. Recreating the same name gives it a new ID and only inherited access. |

Before an owner move or restore, preview who gains or loses access, including changes of edit rights on nested folders. Require confirmation for audience changes. Check the tree and grant revisions at commit and show a fresh preview on conflict. Never silently publish customer material into a shared branch. A writer can influence every later reader, so grant shared editing sparingly.

## Work with a skill

Open **Connections → Library → Skills**. Keep the current folder path visible through every edit. Browse the tree, search names and descriptions, and choose **New skill** or select an existing one. Show the current version and effective audience.

- **Access** lets the owner select a credential by label and unique identifier, then set Read, Edit or No direct grant on any folder. Show direct and effective permissions separately, identify the ancestor supplying inherited access and preview changes recursively. Flag broad grants including the root and show what will remain after revocation. Allow saving an empty grant set. Before saving, check the selected authorization still belongs to this user and connection.
- **Edit** the single Markdown document, including its front matter. Show a local preview and line changes before saving. An explicit save publishes a new version immediately. Keep a dirty draft in memory during preview, warn on navigation, and clear it on loss of access. Never put text in a URL or browser storage.
- **Link** by copying another skill's reference into the document. Resolve links by ID within this library. Show accessible targets as separate navigation actions. Do not fetch arbitrary URLs.
- **History** lists versions with time, actor, action and optional message. Select two versions for a line diff including front matter, with a separate folder-change summary. Default to previous versus current. Select **Restore v3**, review current → v3 and confirm **Save as v8** when v7 is current. The old v7 remains in history.
- **Delete** shows the skill name and folder, warns that links will stop resolving, and asks for confirmation. **Deleted** shows tombstones and allows recovery through the same restore flow. The owner can inspect history even when the head is deleted. A conflicting name or missing past folder requires a new destination or name before restoring.
- **Folders** lets the owner create, rename, move and delete folders. Connection and token creation stay in Switchboard. Block accidental removal of a populated connection via `beforeDelete`. Require an explicit owner-confirmed purge of the library, grants and history before disconnect. Never reattach old data on a new binding.

In the [interactive example](./prototype.html), open **Access** and give X Edit on Engineering. Inspect the effective rights, save, then switch between agent views. Create a nested folder as owner to try inheritance. The prototype uses an in-memory tree, two synthetic credentials and a simplified editor. Reload resets it. Moves, server-side checks, concurrency and persistence are specified here only. Real clients call the API and cannot open owner views.

## Document and links

Each live version holds exactly one UTF-8 `SKILL.md`. A virtual skill directory takes its name from the document. No attachment list, uploaded files, executable hooks, includes, sync commands, watchers or agent-side cache.

Give clients one standing instruction when configuring them, for example “At the start of a task, list the Skills folders available through Switchboard. Find relevant skills by description, read their current instructions and follow relevant links only where authorized. If a required reference is unavailable, say so. Change shared instructions only when asked.” This relies on the client choosing to call the service. It does not register native slash commands or guarantee automatic triggering.

```markdown
---
name: release-check
description: Review a customer release before requesting approval.
---
# Review a release

- Collect the checks that ran against the candidate.
- Follow the [review checklist](skill:2ed65eac-577d-48e8-92a1-947e8c85aa31).
- Ask the release owner to confirm the deployment window.
```

- For v1 accept a documented subset of YAML front matter with exactly two single-line string fields, `name` and `description`. Support plain and JSON-quoted strings. Reject duplicate keys, aliases, tags, directives, complex YAML, unknown fields, invalid Unicode, NUL and empty bodies. Name is a lowercase ASCII slug of 1–64 characters with single internal hyphens. Description is 1–1,024 nonblank characters after trimming. Limit the **whole** document to 32 KiB and require its encoded JSON response to fit the transport budget. Normalize line endings to LF on write. Preserve the rest, including whitespace. Parse once on write and index validated values. No second editable copy of metadata.
- Unique live name per parent folder. Two folders may both have `release-check`. Always return the folder and immutable random skill ID. Never silently choose by name across folders. Recreating a deleted name gets a fresh ID.
- A link is an inline Markdown link with a literal `skill:<uuid>` destination. Recognize links outside code spans and fenced blocks, deduplicate targets and exclude images. No relative filesystem paths. Each ID identifies the same skill through renames, moves and restores. Links follow the current live target. Restoring a source restores its link text, without rolling back other skills.
- A link grants no access. Resolve the target by ID through `getSkill` and check Read on its **current** folder independently of the source. Treat a missing, deleted or inaccessible target as **Unavailable**. Never provide a global existence check, hidden target title, owning folder, backlinks or suggestions. Writes validate syntax only, so they cannot probe hidden targets. No automatic expansion or execution. Clients following several references should track visited IDs and bound depth.
- The label and opaque ID are literal source text visible to every reader of that source. Use neutral labels in shared folders. Do not auto-fill customer names, paths or previews. Prefer customer → shared references. A user who types confidential text into a shared document is publishing that text to its readers.

## Client interface

The following operations are proposed for the `skills` service. Bind each call to **one** library connection. Discover the visible entry points with `listFolders`, search within the permitted tree, then read the required instructions. All returned paths begin at a visible entry point. Omit hidden parent IDs, full paths, hidden sibling names, ordering gaps, child counts and aggregate totals that could reveal other folders. Disambiguate identically named entry points by opaque ID.

| Operation | Input | Result |
| --- | --- | --- |
| `listFolders` | Optional parent ID and cursor | With no parent, return each visible folder whose parent is absent or hidden. Otherwise list direct visible children of the readable parent. Return ID, name, effective mode and next cursor |
| `listSkills` | Optional folder ID, query, cursor, limit | Current summaries under the readable folder recursively, or across all visible branches by default. Return ID, folder ID, visible relative path, effective mode, name, description, version and updated time |
| `getSkill` | Skill ID | Summary, complete `markdown` and the referenced IDs parsed from the text |
| `createSkill` | Folder ID, markdown, request ID | Created skill ID, folder ID and version 1 |
| `updateSkill` | Skill ID, base version, markdown, optional new folder ID, request ID | Same ID and resulting version |
| `deleteSkill` | Skill ID, base version, request ID | ID and tombstone version |

All writes accept an optional short message. Use closed schemas. Reject extra arguments, including identity, privileges, files or alternate destinations. Filter by current authorization before search, counting, ordering and pagination. Bind opaque cursors to connection, credential, filter, ordering and visible tree and access revisions. Use a stable ID tie-breaker. Reject stale cursors and restart from the visible entry points. Avoid exposing global revision counters or signaling unrelated hidden changes. Page by both count and encoded size. Start with 25 items and cap at 50. Never emit truncated instructions. Return an explicit size error at write time if a full document cannot round-trip.

Example calls from X after discovering the library. Short labels stand for opaque IDs.

```json
{"connection":"lib","operationId":"listFolders","body":{}}
{"connection":"lib","operationId":"listSkills","body":{"folderId":"cx","query":"release"}}
{"connection":"lib","operationId":"getSkill","body":{"id":"s1"}}
{"connection":"lib","operationId":"updateSkill","body":{"id":"s1","baseVersion":7,"requestId":"r8","markdown":"---\nname: release-check\ndescription: Check a release candidate.\n---\nVerify the candidate and record the result.\n"}}
```

For every object lookup, enforce Read on its current folder before disclosing existence. Missing, hidden or deleted objects, including parents and move destinations, return the same `404 unavailable`. For a readable target without Edit, return `403 edits_disabled`. Check the destination for creates, the source for edits and deletes, and both for moves. Reject a move requiring owner review without naming other clients. Only after these checks may a stale write return `409 version_conflict` with the current version. Re-read and submit a deliberate new edit. Duplicate names return `409 name_taken` within the authorized destination. Reject malformed documents with bounded field errors. The operation must not return inaccessible data on any error or retry.

## Switchboard integration

**Existing host features.** Use a separate `switchboard-plugin-skills` package under `plugins/skills/`, with a direct local connection method, a fresh random account ID per new library and no external credentials. Preserve identity on a genuine reconnect. Reject raw outbound requests. Use `ctx.dataDir` for storage and `ServiceDefinition.views` for the owner interface. Bind all records to the host's opaque `binding.storageKey`. Check the connection-views capability and declare the host features required before allowing setup.

Use a split collection and detail pane, one Markdown form with preview and diff tools, paged history and a literal diff screen. Use paged folder collections with breadcrumbs and separate screens for grant editing, audience review and restore confirmation. One scalar select per direct grant suffices. For large trees, edit one folder at a time and render the affected subtree preview before committing. Use `navigate` actions for same-connection links because the host preview intentionally leaves Markdown links inert. Use closed scalar view schemas, `revision` for conflicts and `intentId` for retries. Recheck access after every await and immediately before effects. Owner views require a local signed-in owner session. A hidden button is never an authorization check.

**Proposed generic host addition.** The inspected plugin API has no general in-process REST/MCP handler for local data. Views are session-only. OpenAPI describes HTTP calls to an upstream, and the existing shared categories do not model an instruction library. Add one reusable local operation dispatcher, keeping all skill semantics in the plugin. This is the implementation dependency for client access.

1. Let a service declare operations with stable ID, description, read/write classification, closed JSON input/output schemas and a server handler. Advertise capability support and reject duplicate operation IDs. Expose discovery and dispatch through MCP's existing `list_connections → search_operations → get_operation → call_operation` flow and a proposed `POST /api/connections/:id/local-operations/:operationId` for scoped API clients. Publish the same operation schemas to both. Never route a local operation through the HTTP proxy, a loopback listener or a view command. Disable peer forwarding in v1.
2. Core resolves the authenticated owner, token audience and **current** selected connection IDs before discovery, dispatch and receipt replay. Normalize unknown and disallowed connection errors across discovery and dispatch. The existing MCP connection lookup distinguishes these cases, so align it before relying on connection-name privacy. Pass a trusted binding with the **same storage key as the owner view**, an opaque caller key specific to this authorization and connection for grants, attribution and retries, cancellation signal and a live access guard. No raw tokens or client-supplied identity. Revalidate grants, plugin generation and binding before a commit and before returning data. A stale call fails closed. For an owner view, attribute changes to the owner of the binding. For a client, store a pseudonymous caller key and display an owner-visible label only if supplied by core.
3. Extend the trusted owner view context with a paged, read-only list of eligible credentials for this binding and a way to revalidate a selection. Return a safe display label and the **same opaque key** used at dispatch. Derive it from a non-reused API token or MCP authorization identity and its connection grant generation. Preserve it across legitimate access-token refreshes. Rotate it when a credential is replaced or the connection is removed and later re-added. An application name, OAuth client ID or user ID alone cannot distinguish workspaces. Reject missing identities. Revoke stale keys before pruning orphaned grant rows. This generic identity support is proposed alongside the dispatcher. Folder policy stays in the plugin.
4. Use bounded structured results, no-store responses and metadata-only activity recording for these calls. Audit actor, connection, operation, status and duration. Exclude input, result, text, search terms, titles and link destinations from audit payloads, saved request capture, errors and logs. Existing HTTP request-body logging makes a plain proxy implementation a poor fit. Core tests should use a generic synthetic record service.

## Durable history

Use plugin-owned SQLite under `ctx.dataDir` with restrictive permissions. Treat the database, journal and backups as sensitive plaintext unless the deployment provides encryption. Never store instructions in connection credentials. Use the library binding in every key, unique constraint and foreign key.

| Table | Contents within one binding |
| --- | --- |
| libraries | Root folder ID, tree revision and grant revision |
| grants | One row per credential key and folder ID, mode Read or Edit, changed by and timestamp. Absence means no direct grant |
| folders | Immutable ID, parent ID, display name, revision |
| skills | Immutable ID, head version, current folder ID, indexed name and description, deleted flag |
| versions | Skill ID, increasing version, parent version, action, folder ID and path at save, full document or tombstone, actor, timestamp, message, restored-from version |
| receipts | Caller, operation, request ID, canonical input digest, minimal result, expiry |

Initialize the library once via an explicit owner command. Rendering has no side effects. An uninitialized library returns empty listings. Start with no grants. Index folders by parent and direct grants by credential and folder. For a lookup by ID, walk the parent chain to the root in one consistent snapshot. For a listing, traverse down from the caller's grants, carrying the stronger mode into each child and merging overlaps by folder ID. Do not load hidden documents to filter in the browser.

Use a transaction for each change. Serialize hierarchy, grant and skill mutations against one another. Validate the owner or current credential, actual source and destination, effective permissions and expected revisions in that transaction. Recheck host access before commit. Update snapshots, heads, any grant or tree revisions and the receipt atomically. Never serve a result from a stale authorization snapshot. Record owner-only grant changes with credential, folder ID and old and new direct mode.

Deduplicate writes for 24 hours within the same caller and operation. Check current rights before replay, including the tombstone's folder for a deleted skill and both endpoints for a move. Keep the original folder IDs in the receipt. If the object moved again or access changed, revalidate the current location too. Fail closed if access cannot be proven. Reject different input with the same key. After expiry reconcile before retrying. Enforce live name uniqueness in the database. Unchanged updates return the existing version. Deletes append tombstones. Restores append snapshots. History survives reloads and restarts until explicit purge.

## Acceptance checks

- Start with a library-scoped credential and no grants. Verify empty lists and unavailable direct reads. Give X access only to Operations. Verify it appears as an entry point without Customer X, Customers or any inaccessible paths, IDs or counts.
- Grant Company Read and Engineering Edit to X. Verify that new descendants inherit Edit, siblings keep Read and overlapping grants do not duplicate results. Revoke each grant first in separate runs. Check a weaker child grant cannot limit an ancestor, and a root grant covers future branches.
- Move a subtree with direct and inherited grants, review the audience and check both gains and losses. Reject a concurrent stale preview, cyclic move or client move between different audiences. Delete and recreate a folder name and verify its old direct grants are gone.
- Use two credentials with the same label. Verify separate rights, revocation during a request, replacement and removal followed by re-adding the connection. No new credential inherits old grants.
- Give X and Y the sample grants. Verify lists, search, pagination, links, direct guessed IDs and write errors across both transports. Try a foreign folder ID, a stale cursor, a revoked token and a replay after revoking Edit. Check that no hidden data or instruction text appears in logs.
- Create, read, rename, move and delete from a client. Read from the web app after every step. Verify a read-only client can do none of the mutations. Check web session, token, MCP and peer boundaries separately.
- Link two skills, rename the target, delete it, reuse the name, then restore the original to another name. Verify identity, broken links, cycles and cross-folder isolation throughout. Confirm a shared document never acquires an automatic private label.
- Race two saves and a rollback against the same base. Exactly one wins. Recover a lost response by repeating the request ID. Restore a deleted skill and compare non-adjacent versions after a server restart.
- Reject extra files, oversized text, invalid front matter and executable content surfaces. Confirm preview initiates no fetches. Verify the complete client workflow without filesystem access on the agent.
