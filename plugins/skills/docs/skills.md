---
title: Manage and share skills
services: [skills]
---

# Manage and share skills

Each Skills connection stores a library of instructions on this Switchboard instance. A skill contains one `SKILL.md` document. Agents retrieve instructions on demand. Switchboard does not sync them to client machines or run their contents.

## Set up a library

1. Add a **Skills** connection using **Local connection**. Give the connection a name, such as **Library**.
2. Open **Skills** on its connection card and choose **Initialize library**. Only the owner can administer the library through a signed-in web session.
3. Choose **New folder** to organize skills. Create more folders inside an existing one to build a hierarchy.
4. Create an API token or MCP authorization per workspace and select this connection directly or through a Switchboard client role.
5. Open a folder and choose **Access**. Set grants, choose **Review changes**, check the affected folders and choose **Save access**.

## Share a folder

Each row controls one grant on the open folder. **Effective now** shows the saved permission, including grants from parents and roles. Review changes to see the proposed result. A grant covers this folder and every current and future subfolder. It never grants access to a parent or sibling.

| Row | Who gets the grant |
| --- | --- |
| All clients | Every current and future token or MCP authorization that can use this connection |
| Role | All current and future members of that role |
| Client | Just the selected authorization |

**Read** allows discovery and reading live skills. **Write** includes Read, creation, edits and deletion. The API calls this mode `Edit`. A writer can move a skill between writable folders with the same audience and permissions. Only the owner can manage folders, access, and history.

**None** removes the direct grant in that row. The strongest remaining grant wins. For example, give **All clients** Read on a common folder and give one role Write on a child. Removing that role grant leaves Read in place. There are no deny rules. To keep a branch private, share only its siblings. Check root access carefully since it covers the entire library.

## Share with a Switchboard client role

1. Open **API tokens → Client roles** in Switchboard. Create or edit a role and include this Skills connection. You can set folder access before assigning any clients.
2. Open the folder in **Skills → Access**. Choose **Roles**, set the role to **Read** or **Write**, then choose **Review changes** and **Save access**.
3. Select the role when authorizing a client or editing its access in Switchboard. It inherits the role’s folder grants immediately.

**Both** is the default and shows roles first, followed by **All clients** and individual clients. **Roles** shows only roles that include this connection. **Clients** shows **All clients** and individual clients. Filtering only changes which rows you see. Save edits before switching filters or moving to the next page of 30 rows.

Changing a client’s role replaces its inherited role grants. Individual grants remain while the client keeps access to this connection. The short identifier distinguishes clients with similar names. Refreshing OAuth tokens keeps individual grants. Replacing a token or removing and restoring its connection requires new individual grants. Revoke a token to cut off its access immediately. Clients may retain text they already received.

Renaming a role preserves its grants. Removing this connection from the role and adding it back restores the role’s grants. A new role with the same name as a deleted role starts without those grants.

## Upgrade an existing library

This version runs in an isolated worker with storage permission only. Use a Switchboard version with isolated local operations and offline migration support. Back up the entire instance before upgrading. You can migrate directly from versions 1.0.0, 1.1.0 and 1.2.0.

In version 1.1.0, roles belonged to a single library. Migration converts each former member’s access into individual folder grants. When grants overlap, the strongest grant wins. A Switchboard role with the same name receives no access from this conversion. Review the individual grants after upgrading. To manage them as a group again, grant a Switchboard client role access and remove redundant individual grants. Version 1.2.0 already uses Switchboard roles and keeps those role assignments.

Install and approve the isolated version. Stop Switchboard. In the Switchboard installation, use the same data directory and secret key as the server. Replace `CONNECTION_ID` with the existing connection ID, including its `c_` prefix.

```sh
npm run migrate:local -- skills CONNECTION_ID
```

Check the connection, plugin source, digest and database size in the preview. Only if they match, copy the returned `review` value into the command below.

```sh
npm run migrate:local -- skills CONNECTION_ID --apply REVIEW_CODE
```

Repeat for each existing library and restart Switchboard. Check the folders, grants and history. The original database remains protected by the same filesystem permissions. Retain the backup. If interrupted, repeat the preview and retry only if it matches. If Switchboard reports conflicting destination data, stop and check the backup and installed version.

## Storage limits

The complete library, including history, deleted versions and request receipts, must fit in 8 MiB of JSON and 2,160 KiB after compression. The offline source file must be at most 32 MiB. Oversized conversions and writes fail without trimming history. Large groups with many overlapping grants can also exceed the conversion limit. Keep the original database and check the role memberships before retrying. This version uses dropdowns for access and does not offer JSON import or download. Use an instance backup to preserve data.

## Write and link skills

Open a folder and choose **New skill**. Enter the name, when to use the skill and the instructions. Choose **Edit SKILL.md** to paste or edit a complete document like this one.

```markdown
---
name: release-review
description: Review a candidate before publishing a release.
---
# Check the candidate

- Verify the tests ran against the candidate revision.
- Record any unresolved issues.
```

Names are unique within each folder. Use up to 64 lowercase letters, digits and single internal hyphens. The description can contain up to 1,024 characters. Use JSON double quotes around values containing YAML punctuation. Extra fields, attachments and empty instructions are unsupported. Keep the whole document within 32 KiB.

Copy the **Markdown link** shown below a saved skill and paste it into another skill. The reference follows renames and moves. Readers see the literal label and ID, so use neutral labels in shared content. Following a link requires separate access to the target. Deleted or inaccessible targets are unavailable. The preview leaves links inert. Use **Linked skills** below the editor to open a saved reference.

## Edit, compare and restore

Review the draft with **Preview** and **Changes**, then save. Changes take effect immediately. If another writer saved first, compare their changes with your draft before reconciling. Use **History** to compare an earlier version against the current one or another revision. Restoring publishes a new version in the current folder and retains history. Use **Deleted** to recover a skill, choosing a different name if the old one is taken.

Use **Folder settings** to rename, move or remove an empty folder. Deleted skills still occupy their folder until restored and moved. Moving a folder preserves direct grants and changes inherited access. Review the audience before confirming. To disconnect an initialized library, first purge it in the root folder settings. Purging permanently removes all its content, history and permissions. Back up the instance data directory before purging. Documents and history are stored in local SQLite files without application-level encryption.

## Use from a client

Over MCP, use **list_connections**, **search_operations**, **get_operation** and **call_operation** with the library connection. Supply arguments in `body`. With an API token, GET `/api/connections/{id}/local-operations` for schemas and POST a JSON object to `/api/connections/{id}/local-operations/{operationId}`.

| Operation | Usage |
| --- | --- |
| `listFolders` | Start with `{}`. Supply `parentId` to list children. |
| `listSkills` | Search visible names and descriptions with `query`. Restrict to a subtree with `folderId`. |
| `getSkill` | Pass `id` to retrieve the current document, version and linked IDs. |
| `createSkill` | Provide `folderId`, `markdown` and `requestId`. |
| `updateSkill` | Provide `id`, `baseVersion`, full `markdown` and `requestId`. Optionally include a new `folderId`. |
| `deleteSkill` | Provide `id`, `baseVersion` and `requestId`. |

For both lists, pass `nextCursor` as `cursor` with the original filters until absent. Restart on `stale_cursor`. Use a fresh UUID as the request ID for each write. Retry an identical write with the same ID within 24 hours if the response was lost. On `version_conflict`, fetch the latest document and reconcile before trying again with a new request ID. If an item is unavailable, check the selected connection and folder grants.

Agents need to be told to discover relevant skills and retrieve them before working. A useful starting instruction is “List shared skills for this task, read the relevant ones and follow authorized links. Only change instructions when explicitly asked.”
