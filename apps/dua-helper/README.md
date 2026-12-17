# Dua helper (Phase 1)

One file, `dua-helper.mjs`, that links your computer to Dua. Phase 1 only tells Dua two things: that the
computer is on, and the **names** of the folders you chose. It reads no file, runs no command and sends no
folder path. Needs Node 24 (the same version as the backend). No packages to install.

## Steps

1. In the Dua app, open Computers and press Add. It shows a code like `DUA-7K3P-QX9M` for 10 minutes.
2. On the computer: `node dua-helper.mjs pair DUA-7K3P-QX9M --name "Fareed PC"`
3. Share a folder: `node dua-helper.mjs share "C:\Users\you\Projects"` (Dua sees only `Projects`).
4. Keep Dua updated: `node dua-helper.mjs run`. Leave that window open. Ctrl+C stops it, and the app shows
   the computer as off after about 2 minutes.

Other commands: `status` (what is linked and shared), `unshare Projects`, `forget` (deletes the link on this
computer; remove it in the app too).

## Where things are kept

`~/.dua-helper/config.json` (on Windows `C:\Users\you\.dua-helper\config.json`) holds the server address,
the computer token and the full folder paths. Treat it like a password: anyone with this file can make Dua
show the computer as on. Removing the computer in the app makes the token useless at once.

Server side: `POST /api/computers/pair` and `POST /api/computers/heartbeat` in `API_CONTRACT.md`, section
"Computers (Phase 1: link and presence)".
