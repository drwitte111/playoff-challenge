# Firebase setup (about 10 minutes, free tier)

Everything here fits in Firebase's free **Spark** plan. No credit card needed.

## 1. Create the project
1. Go to https://console.firebase.google.com → **Create a project**.
2. Name it (e.g. `playoff-challenge`). Google Analytics: off.
3. Note the **Project ID** shown under the name (e.g. `playoff-challenge-a1b2c`).

## 2. Turn on Firestore (the database)
1. Left menu → **Build → Firestore Database → Create database**.
2. Edition: **Standard**. Location: `nam5 (United States)`. This can't be changed later.
3. Start in **production mode**. The real rules get deployed from this repo.

## 3. Turn on sign-in
1. **Build → Authentication → Get started**.
2. **Sign-in method** tab → enable **Google**. Set the support email → Save.
3. **Settings → Authorized domains**: add `drwitte111.github.io`.

## 4. Register the web app (gets the config)
1. **Project settings** (gear icon) → **Your apps** → web icon `</>`.
2. Nickname `web`. Leave Firebase Hosting unchecked (the site runs on GitHub Pages).
3. Copy the `firebaseConfig` block it shows (apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId).

These values are **not secret**: they ship to every browser that opens the app. It's fine to paste them into the chat.

## 5. Make yourself admin
1. Open the app once and sign in with Google (or sign in from Authentication → Users → Add user).
2. **Authentication → Users**: copy your **User UID**.
3. **Firestore → Start collection** → ID `admins` → Document ID = your UID → add any field (e.g. `name: "Commissioner"`) → Save.

## 6. Deploy rules
```bash
npm install
npx firebase login
npm run deploy:rules
```

The website itself is hosted on **GitHub Pages**, not Firebase Hosting: every push to `main`
builds and publishes https://drwitte111.github.io/playoff-challenge/ (`.github/workflows/pages.yml`).
GitHub repo → Settings → Pages → Source must be **GitHub Actions**.

## Optional: let Claude deploy and load data directly
Claude can deploy rules and seed players/stats from a cloud session if it has a **service account key**:
**Project settings → Service accounts → Generate new private key**.
This key is full admin access to the project. Only upload it to the session if you're OK with that.
It's git-ignored and never committed. Delete it later under Service accounts → Manage keys.

## Local development
```bash
npm run test:rules    # security-rule tests (needs Java 21+)
npm run emulators     # local Auth + Firestore
npm run dev:emu       # app at http://localhost:5173/playoff-challenge/ against the emulators
npm run dev           # app against the real project
```

## Status (project `playoff-challenge-edb89`)
- [x] Project, Firestore (`nam5`), Google sign-in, web app registered
- [x] Web config in `src/firebase.js`
- [x] Security rules + indexes deployed
- [x] `drwitte111.github.io` added to authorized domains
- [x] Season `2026-27` created (entries open, no lock times yet)
- [ ] Commissioner admin: after first sign-in, `npm run admin -- make-admin <email>`
- [ ] Player pool: load once the playoff field is set
- [ ] Lock times: `npm run admin -- set-lock wildcard <ISO time>` per round
