# RPGMV Decrypter & Viewer

A web app for viewing and decrypting files from RPG Maker MV / MZ games, right in your browser:
**https://zaher-neon.github.io/rpgmvp-png_-viewer/**

- **Images** (`.rpgmvp`, `.png_`): decrypted with no key needed
- **Audio** (`.rpgmvo`, `.ogg_`, `.rpgmvm`, `.m4a_`): the key is found automatically from any image or from `data/System.json`, or you can paste it in
- **Whole folders**: pick or drop a game folder and every subfolder is searched; files are shown grouped by folder, with unencrypted media included
- Gallery with search, type and folder filters, sorting and adjustable thumbnail size
- Full-screen viewer with zoom, pan, pinch-zoom and keyboard navigation, a checkerboard background for transparency, and a pixel-perfect mode
- Download single files, **download everything as a ZIP** with folders kept, or **save straight to a folder** (Chrome / Edge)
- Nothing is uploaded: all processing happens locally

Plain HTML, CSS and JavaScript with no framework, dependencies or build step.

## How the decryption works

RPG Maker adds a 16-byte `RPGMV` header and XORs only the next 16 bytes of the file with the game's key. Every PNG starts with the same 16 bytes, so images can be restored without the key, and the key can be worked out from any image. That key then decrypts the audio.

## Run locally

ES modules need to be served over HTTP:

```
python -m http.server 8000
```

Then open http://localhost:8000.

## Files

| File | Purpose |
|---|---|
| `index.html` | Page markup |
| `css/style.css` | Styles (light / dark) |
| `js/rpgm.js` | File format: detection, key recovery, decryption |
| `js/zip.js` | Small ZIP writer for "Download ZIP" |
| `js/app.js` | UI: loading files, gallery, viewer, export |
| `flutter_service_worker.js` | Clears the old Flutter version's cache for returning visitors |

Only use this on games you own or have permission to work with.
