# Switchboard Skills

Create, share and version single-document agent skills. Share a folder with all authorized clients, a Switchboard client role, or individual clients. Download and import a JSON copy of the library. Manage the library from the connection's Skills view.

Install `tader/switchboard-plugin-skills` on a Switchboard host supporting connection views v1 and local operations v1. The radio matrix and file controls require a host with viewControls v1. Client roles require clientRoles v1, and the segmented filter uses viewSelectors v1. Older hosts retain individual grants and show only the controls they support. The plugin runs on Node 24 with no runtime packages.

[Setup, grant semantics and client operations](plugins/skills/docs/skills.md)

Run `npm ci`, `npm run check` and `npm test` to verify a checkout.
