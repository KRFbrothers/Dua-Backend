# Dua helper

One file, `dua-helper.mjs`, that links your computer to Dua. It tells Dua that the computer is on and the
**names** of the folders you chose. While `run` is open, Dua AI can also **list a shared folder or read one
text file** in it (read only). It never writes, moves, deletes or runs anything, and never sends a folder
path. Needs Node 24 (the same version as the backend). No packages to install.

## Steps

1. In the Dua app, open Computers and press Add. It shows a code like `DUA-7K3P-QX9M` for 10 minutes.
2. On the computer: `node dua-helper.mjs pair DUA-7K3P-QX9M --name "Fareed PC"`
3. Share a folder: `node dua-helper.mjs share "C:\Users\you\Projects"` (Dua sees the name `Projects`;
   only while `run` is open can Dua AI list it and read text files in it).
4. Keep Dua updated: `node dua-helper.mjs run`. Leave that window open. Ctrl+C (or closing it) finishes any
   active read, tells Dua the computer is off right away, and stops; if the server cannot be reached, the
   app shows it as off after about 2 minutes.

Other commands: `status` (what is linked and shared), `unshare Projects`, `forget` (deletes the link on this
computer; remove it in the app too).

## What Dua AI can and cannot read

- Only inside a folder you shared. Every request is checked again on this computer: `..`, absolute paths,
  drives and symbolic links that point outside the folder are refused.
- Never listed or read: `.env` files such as `.env.local`, `prod.env` and `.envrc` (but `.env.example` is
  fine), keys and certificates (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa`), `.npmrc`, `.netrc`,
  `.pgpass`, `credentials` and `secrets` files, service account and client secret `.json` files, and the
  folders `.ssh`, `.aws`, `.gnupg`, `.git`, `.kube`, `.azure`, `.docker` and `.dua-helper`. These folders, and
  folders inside them, cannot be shared either. A link or a Windows short name to one of them is refused too.
- A text file that contains a private key (a `BEGIN ... PRIVATE KEY` line) is refused. Any other password or
  key inside an ordinary file is **not** detected, so share project folders, not your whole home folder.
- Two shared folders cannot have the same name, because Dua tells them apart by name.
- Text files only (binary files are refused). A list shows at most 200 entries and a read returns at most
  200,000 characters (fewer when the text has many quotes or new lines); the answer says when it was cut.
- Files you did not share, and the folder paths on this computer, are never sent. The helper does not log
  file contents.

## Where things are kept

`~/.dua-helper/config.json` (on Windows `C:\Users\you\.dua-helper\config.json`) holds the server address,
the computer token and the full folder paths. Treat it like a password: anyone with this file can make Dua
show the computer as on. Removing the computer in the app makes the token useless at once.

Server side: `POST /api/computers/pair`, `POST /api/computers/heartbeat` and `POST /api/computers/disconnect` in `API_CONTRACT.md`, section
"Computers (Phase 1: link and presence)"; `POST /api/computers/reads/next` and `/reads/:id` in the section
"Computers (Phase 2: read shared folders)".
