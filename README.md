# Switchboard Skills

Create, share and version single-document agent skills. Share a folder with all authorized clients, a Switchboard client role, or individual clients. Manage the library from the connection's Skills view.

Install `tader/switchboard-plugin-skills` on Switchboard 0.26.0 or later. The Deno worker uses persistent storage without network or host folder grants. Existing libraries require the offline migration described in the setup guide. The isolated view uses dropdowns and does not support file transfers.

[Setup, grant semantics and client operations](plugins/skills/docs/skills.md)

Run `npm ci`, `npm run check` and `npm test` to verify a checkout.
