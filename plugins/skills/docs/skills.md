---
title: Manage and share skills
services: [skills]
---

# Manage and share skills

Each Skills connection stores a library of instructions on this Switchboard instance. A skill contains one `SKILL.md` document. Agents retrieve instructions on demand. Switchboard does not sync them to client machines or run their contents.

## Set up a library

1. Add a **Skills** connection using **Local library**. Give the connection a name, such as **Library**.
2. Open **Skills** on its connection card and choose **Initialize library**. Only the owner can administer the library through a signed-in web session.
3. Choose **New folder** to organize skills. Create more folders inside an existing one to build a hierarchy. On narrow screens use **Show details** to reach the folder actions.
4. Create a separate API token or MCP authorization per workspace. Select the library connection. A new authorization sees no folders until you grant access.
5. In **Skills → Access**, select the client and a folder. Choose **Grant read** or **Grant edit**, review the effective permissions and select **Save access**.

If two authorizations have the same name, give them distinctive names on the API tokens page. The short identifier shown beside a name distinguishes authorizations within this library. Refreshing an OAuth access token retains access. Replacing a token or removing and re-adding this connection requires new grants.

## Share only the intended folders

A grant covers all current and future descendants. Read allows discovery and reading live skills. Edit also allows creation, edits and deletion. An editor can move a skill between writable folders with the same audience and permissions. Only the owner can move folders, change the audience or access history.

For example, give both agents Read on **Personal** and **Company**. Under **Customers**, give the first agent Edit on **Customer X** and the second Edit on **Customer Y**. Leave **Customers** itself ungranted. Each agent sees its own customer as an entry point. Granting the parent would expose every customer.

The strongest permission applies. To let a client edit only one part of a shared library, grant Read on the parent and Edit on that child. **Remove direct grant** leaves any inherited or independent grants in effect. There are no deny rules. To exclude a branch, grant only the branches that should be visible. To revoke everything immediately, revoke the token. Clients may retain text they already received.

## Write and link skills

Open a folder, select **New skill** and replace the example. Use a single-line name and description in the front matter, then add instructions.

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
