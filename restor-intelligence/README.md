# Restor Intelligence

A demo of an agent that helps a mill find where restoring natural vegetation can raise yields across the farms that supply it. All mill and farm names shown are invented.

Live: https://andrewcottam.github.io/web_apps/restor-intelligence/

## 📑 Table of Contents

- [Layout](#layout)
- [Running locally](#running-locally)
- [Deploying](#deploying)
- [Names and privacy](#names-and-privacy)

## Layout

- `src/`: the source (`index.html`, `main.js`, `public/`).
- `index.html`, `assets/`, `restor-intelligence.jpg`: the built app. Do not edit these by hand.

## Running locally

```bash
cd src
npm install
npm start
```

Open http://localhost:5173/web_apps/restor-intelligence/. The port must be 5173, because the data services only accept that one. Sign in with a Restor account.

## Deploying

```bash
cd src
npm run build
```

Commit the built files with the source and push to `gh-pages`.

## Names and privacy

`anonymiseFarm` in `src/main.js` replaces each farm's name and ID and drops contact columns as the data loads. The data service still sends the original values to the browser, so they can be seen in the network inspector.
